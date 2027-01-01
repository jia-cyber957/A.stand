# Async Doorbell, Check-ins & Recovery

Read this reference when choosing how to wait for a job, when `agent_relay_ask` / `agent_relay_poll` returns a check-in, or when recovering interrupted or completed work. The Layer-2 summary lives in [../SKILL.md](../SKILL.md).

Use `agent_relay_session(action="doctor")` to diagnose daemon startup, upstream connection, or CLI failures.

## 1. Choose how to wait

Read `wakeMode` and `wakeGuidance` from `agent_relay_session(action="status")`. Use the effective mode, not `limits.asyncBackgroundMode` alone: a configured override takes precedence. For `agent_relay_ask` (including `mode="review"`):

| `wakeMode` | Effective seconds if `waitSec` is omitted | What to do |
| --- | ---: | --- |
| `terminal_doorbell` | 0 | Launch asynchronously. Use the returned doorbell only on a host that can wake the chat. |
| `mcp_long_poll` | 120 | Wait for a result or check-in. If unfinished, stay in the current turn and keep polling via `agent_relay_poll(jobIds=[...])` until completion. Never use a doorbell or `wait-job.mjs`. |

The `120` above is the default Mode B budget when the host tool timeout is short or unknown. Read the session's live budget from `limits.defaultBlockingWaitSec` (up to `600` when the host MCP tool timeout is configured to `900`s) and `limits.maxBlockingWaitSec` (`120`–`800`, i.e. `600–800`s long-polls on 900s-configured hosts). Explicit `waitSec: 0` launches asynchronously in either mode. A positive value requests a wait clamped to `limits.maxBlockingWaitSec`. Do not poll a completed job again, and never re-dispatch a duplicate task while an original cell/tool handle is still running — wait on the original handle. A terminal doorbell, supplied **only in Mode A (`terminal_doorbell`)**, looks like this:

```
Doorbell (zero-token background wakeup): node "<distDir>/wait-job.mjs" --data-dir "<dataDir>" <jobId>
```

**Doorbell steps for wake-capable hosts in `terminal_doorbell` mode**

1. Call `agent_relay_ask` (or `agent_relay_ask(mode="review")`) **without `waitSec`** and keep the returned `jobId`. If the job is unfinished but no doorbell was returned, use `agent_relay_poll` instead. Include the host's actual `conversationId` when available so an outstanding job can be found in that conversation after a restart.
2. Run the exact returned command in the host’s background terminal. In Antigravity use `IsDaemon: true` and `WaitMsBeforeAsync=500`, without `NotificationTimeoutSeconds`.
3. While you wait, you can continue independent work or leave the conversation available for the user. The doorbell process is bound to the host. If the host closes, the next session can recover persisted results or interrupted work.
4. When the doorbell wakes you:
   - **Completed** → read the result (including the saved output if referenced), acknowledge receipt, verify the work, and report the outcome. Polling and reading the output are lead-agent actions.
   - **Check-in** → review the elapsed time, time since real activity, and latest useful step. Decide whether to wait, inspect further, steer where supported, or stop. When continuing to wait, run the returned rearm command to start the next interval. You may handle a routine check-in without sending the user a progress message.
5. Use `agent_relay_poll(jobId=...)` as the manual fallback.

**Mode B `mcp_long_poll` (including Codex): stay in long-poll, no doorbell.** Codex and other Mode B hosts never start a new chat turn from background events. Do **not** end your turn and proactively ask the user to send a follow-up message to fetch a running job's result. Instead stay in the current turn and loop `agent_relay_poll(jobIds=[...])` long-poll until completion — single waits can run `600–800`s on 900s-configured hosts (`limits.maxBlockingWaitSec`), and a check-in simply means review progress and keep polling. Wait on the original cell/tool handles rather than re-dispatching duplicate jobs, and never invoke `wait-job.mjs` or a doorbell in Mode B. Scoped `agent_relay_session(action="recover")` / `action="ack"` is for **user-initiated recovery** (for example after a restart, a new chat, or when the user themselves asks to continue/check background work): run one scoped `recover`, read the result, then `ack`. Mode A (`terminal_doorbell`) doorbells and the Turn-1 role prefix are unaffected.

**Doorbell exit codes** (a brief receipt includes a log locator for deeper inspection):

| Code | Meaning | Lead Agent action |
| --- | --- | --- |
| `0` | every watched job `completed` | verify + report |
| `1` | at least one job `error` / `interrupted` | open the job detail, decide resume or take over |
| `2` | a running job silent > `--stall-sec` (default 180s) | poll with `detail="full"`, then steer / interrupt |
| `3` | the MCP process that owned the job exited | recover when the conversation resumes |
| `5` | `long_run_checkin` during continuing execution | review progress and rearm when waiting again |

Optional flags: `--stall-sec 180`, `--timeout-sec 3600`. It can watch many jobs at once: `node wait-job.mjs --data-dir "<dataDir>" job_a job_b`.

**Crash recovery**: A.stand persists job status, session checkpoints, and terminal output. A running snapshot owned by a dead host becomes interrupted on startup. On “继续” or a status request, look up recovery **once** if the thread shows outstanding A.stand work, a relevant restart, or an explicit job reference. Use known `jobId`s or the actual conversation ID together with the original workspace. Skip recovery on regular conversation and new tasks. Acknowledge a completed result after reading it. Receipt is independent of user acceptance. For a matching interrupted job, use `agent_relay_ask(resumeJobId=...)` with the original role and workspace returned by recovery. The checkpoint supplies the original session and model. Ask only when matching is ambiguous or the checkpoint is insufficient. Main-model quota exhaustion can leave workers active while the host is running. After a restart, the persisted checkpoint determines what can continue.

**Durable handoff API**: `agent_relay_session(action="recover")` reads persisted job snapshots from disk and never restarts a stopped job or consumes unread output. Scope it with exact `jobId` / `jobIds`, or with the original `cwd` plus `conversationId`; recovery only matches the same workspace and conversation (the recent-job window is 24 hours by default). Each recovered row reports `status`, `sessionId`, `logPath`, `outputPath`, `checkpointPath`, `worktree`, `resumable`, and `resultUnread`. Resume only a `resumable` interrupted job through `agent_relay_ask(resumeJobId=...)`; read a completed result through `agent_relay_poll` or its saved output first. Then record a durable receipt with `agent_relay_session(action="ack", jobId="<id>", kind="result_ack")` — this means the Lead actually read the result, **not** user acceptance. Record real user acceptance separately with `kind="user_accept"`. ACKs are idempotent and a newer completion invalidates an older ACK for the same `jobId`.

**Stall Gatekeeper AI** (`inspectorEnabled`, default OFF): At the silence threshold, the lead receives a check-in directly if the gatekeeper is disabled. When enabled, the gatekeeper uses the bounded task brief and recent timeline. An explicit queue notice from the upstream status stream returns `CONTINUE` within the existing deferral budget. `ALERT` wakes the lead and the timeline shows the explanation. The separate duration check-in can defer twice and wakes the lead at the third interval.

## 2. Non-Interrupting Check-in & Control Protocol

A.stand uses zero-token MCP protocol heartbeats. Check-ins leave the subagent running. Silence check-ins use `silentCheckinMin`. Duration check-ins use `longRunCheckinMin` and can recur while the lead continues waiting.

1. When `agent_relay_ask` or `agent_relay_poll` returns `silent_checkin` or `long_run_checkin`, the subagent is **still running undisturbed**.
2. Review the returned summary (either from the user's configured Inspector Summarizer AI or structured error-prioritized trace).
3. If anything looks suspicious (or errors appear), inspect more deeply **without interrupting** by calling:
   - `agent_relay_poll(jobId="...", waitSec=0, detail="full")` or reading the raw `logPath` file directly;
   - checking real workspace edits via `git diff` or reading touched files directly.
4. Make your Lead Agent decision:
   - **Progressing cleanly / legitimate deep work** → continue waiting with `agent_relay_poll(jobId="...")`.
   - **Drifting off-track, repeating `exit!=0` errors, or fighting sandbox walls**:
     - On **Codex**: redirect mid-flight with native steer via `agent_relay_session(action="steer", sessionId="...", message="...")`.
     - On **non-Codex resumable ACP engines** (for example DeepSeek Harness / `dsh`, Claude Code, CodeBuddy): `agent_relay_session(action="steer", sessionId="...", message="...")` uses `soft_steer` — it gracefully interrupts the active turn and resumes on the same `sessionId` with your correction applied, up to 3 rounds per job.
     - **Fallback for non-resumable turns**: if the engine has no resumable persistent session, request `agent_relay_session(action="interrupt", jobId="...")`, wait for the turn to clear, then call `agent_relay_ask` with the same `sessionId` and a concise corrective delta.
   - **Truly wedged / endless error loop** → stop it cleanly via `agent_relay_session(action="interrupt", jobId="...")` and diagnose/take over.

## 3. Session Lifecycle & Context Hygiene

A.stand uses an **explicit `sessionId` lifecycle** where **clean task isolation always takes priority over Prompt Cache hit rate**:

1. **New or Unrelated Task (Omit `sessionId`)**: Whenever switching to a different task, different module, different problem type, or running an independent review, **always omit `sessionId`**. A.stand guarantees a brand-new, uncontaminated subagent session (never auto-reuses old sessions). Pass a short `title` (e.g. `title="API channel refactor"`). On Turn 1, send goals, constraints, and file pointers rather than raw file dumps.
2. **Follow-Up on the Exact Same Task (Pass `sessionId`)**: Only when continuing, iterating, or fixing review feedback on the **same ongoing task**, pass the `sessionId` printed in the previous turn's footer (`sessionId="..."`) with a concise **delta-only prompt** (new errors, answers, or next instruction — never summarize or re-paste earlier turns) to get 95%–99% Prompt Cache hit rate.
3. **Resuming After a Restart or Model Switch**: Use the scoped recovery procedure above when the conversation indicates a prior unfinished handoff. Use `status` for a requested configuration or overall status view.
4. **Context Hygiene**: Monitor `ctx %` in the footer. Near 70%+, compact that session via `agent_relay_session(action="compact", sessionId="...")` or start fresh for the next subtask.

If an ACP receipt only says that internal asynchronous subagents were dispatched and contains no final result, call `agent_relay_session(action="suspend_wait", jobId=...)` to keep waiting for the same job.

## 4. Account cooldowns and rotation

- Quota depletion automatically releases at the upstream reset time, or after 30 minutes if no reset time is available. Failed authentication and confirmed billing stops require manual release after the account is fixed.
- A hard wall can move the job to another enabled account of the same provider, CLI, and model. New tasks reuse the selected backup across restarts and after the primary recovers. An explicit queue account binding takes precedence. A resumed session keeps its account while it remains available.
- Short throttling, temporary errors, and empty turns return redacted diagnostics for the Lead. The first two consecutive failures leave the account eligible. The third opens a 15-minute circuit on that model and account. A successful turn clears the streak. Upstream queue notices do not count.
- If all accounts for the selected model are unavailable, read the cooldown and quota snapshots in the receipt. The Lead can explicitly select a healthy model and start a fresh task. For `[ALL_ENGINES_EXHAUSTED]`, pause delegation and ask the user whether to wait, restore an account, or continue without delegation.
