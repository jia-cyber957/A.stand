import { MAX_BLOCKING_WAIT_MS } from "./admission.mjs";
import { GATEKEEPER_VERDICT_GRACE_MS } from "./gatekeeper-bridge.mjs";
import { CRASH_RECOVERY_ERROR, MANUAL_STOP_ERROR, isManualStop } from "./job-lifecycle.mjs";

export function createPollingMethods(ops) {
  return {
    private: {
      acpEndedMessage(job) {
        if (isManualStop(job)) return `[STOPPED] ${MANUAL_STOP_ERROR}.`;
        if (["superseded", "evicted"].includes(job?.acpEndReason)) {
          return "This job no longer owns the ACP session's background output. Inspect the latest turn.";
        }
        const zh = ops(this).isZh();
        return zh
          ? "[ACP_PROCESS_EXITED] 原 ACP 进程已退出或被回收。同一任务最多重派 1 次，优先换模型，或明确要求在本回合同步完成；仍失败则由主 Agent 接手或上报用户。"
          : "[ACP_PROCESS_EXITED] The ACP process has exited or been reclaimed. Re-dispatch this task at most once, preferably on another model or with an explicit instruction to finish synchronously. If it fails again, take over or report it to the user.";
      },

      async waitWithCheckins(
        job,
        donePromise,
        { explicitWaitSec, deadline, detail = "summary", onHeartbeat, wakeMode }
      ) {
        const silentMs = this.store.settings.silentCheckinMin * 60_000;
        const remainingMs = Math.max(0, (deadline || Date.now() + MAX_BLOCKING_WAIT_MS) - Date.now());
        const explicitMs = explicitWaitSec ? Math.max(1, explicitWaitSec) * 1000 : Infinity;
        const checkinMs = Math.min(explicitMs, remainingMs);
        let heartbeatTick = 0;

        return new Promise((resolve) => {
          let settled = false;
          let reporting = false;
          let screeningLongRun = false;
          let checkinTimer;
          // Local cooldowns prevent a tight loop when the judge defers or a check-in is already in flight.
          let nextSilenceCheckAt = 0;
          const finish = (result) => {
            if (settled) return;
            settled = true;
            clearInterval(interval);
            clearTimeout(deadlineTimer);
            clearTimeout(checkinTimer);
            resolve(result);
          };
          const checkIn = async (reason, screening) => {
            if (settled || reporting) return;
            reporting = true;
            job.lastCheckinAt = Date.now();
            // The report itself persists the durable checkpoint exactly once (no duplicate write).
            finish(await ops(this).buildCheckinReport(job, reason, detail, screening, { wakeMode }));
          };
          const deadlineTimer = setTimeout(async () => {
            job.lastCheckinAt = Date.now();
            finish(job.status === "queued"
              ? ops(this).queuedPollResult(job)
              : await ops(this).buildCheckinReport(job, "running_checkin", detail, undefined, { wakeMode }));
          }, remainingMs);
          if (checkinMs < remainingMs) {
            checkinTimer = setTimeout(() => checkIn("running_checkin"), checkinMs);
          }

          // Terminal completion is the primary wakeup; a dropped notification still falls back to ticks below.
          donePromise.then(() => {
            if (job.status === "completed") finish(job.result);
            else if (job.status === "failed" || job.status === "interrupted") {
              void this.poll(job.jobId).then(finish);
            }
          });

          const interval = setInterval(() => {
            if (settled || reporting || job.status === "queued") return;
            const now = Date.now();

            // Zero-token MCP protocol progress heartbeat every ~15s (does NOT reset lastActivityAt)
            heartbeatTick++;
            if (heartbeatTick % 5 === 0 && onHeartbeat) {
              try {
                onHeartbeat(heartbeatTick, `running ${Math.round((now - job.startedAt) / 1000)}s`);
              } catch {}
            }

            // Dropped terminal notification guard: if the run settled without waking us, resolve now.
            if (job.status === "completed") {
              finish(job.result);
              return;
            }
            if (job.status === "failed" || job.status === "interrupted") {
              void this.poll(job.jobId).then(finish);
              return;
            }

            if (screeningLongRun) return;
            const screening = ops(this).screenLongRun(job);
            if (screening) {
              screeningLongRun = true;
              void screening.then((wake) => {
                screeningLongRun = false;
                if (settled || reporting || !wake) return;
                const report = ops(this).takeLongRun(job);
                if (report) void checkIn("long_run_checkin", report);
              });
              return;
            }

            const silentFor = now - job.lastActivityAt;
            const sinceLastCheckin = now - job.lastCheckinAt;
            if (silentFor < silentMs || sinceLastCheckin < silentMs || now < nextSilenceCheckAt) return;

            if (!ops(this).isGatekeeperArmed()) {
              // Gatekeeper OFF: surface the silence to the Lead immediately (never silent).
              void checkIn("silent_checkin");
              return;
            }
            if (job.stallAlert) {
              void checkIn("silent_checkin");
              return;
            }
            if (job.gatekeeperVerdictPending) {
              nextSilenceCheckAt = now + GATEKEEPER_VERDICT_GRACE_MS;
              return;
            }
            // Gatekeeper ON: judge first. Deferrals are bounded; the shared judge also feeds the doorbell.
            reporting = true;
            void ops(this).judgeSilence(job, silentFor)
              .then(() => {
                reporting = false;
                if (settled) return;
                if (job.stallAlert) {
                  void checkIn("silent_checkin");
                  return;
                }
                nextSilenceCheckAt = Math.max(now + GATEKEEPER_VERDICT_GRACE_MS, job.gatekeeperNextJudgeAt || 0);
              })
              .catch(() => {
                reporting = false;
                nextSilenceCheckAt = now + GATEKEEPER_VERDICT_GRACE_MS;
              });
          }, 3000);
        });
      },

      queuedPollResult(job) {
        ops(this).queuedJobs(); // refresh 1-based FIFO positions
        const position = job.queuePosition || 1;
        const freeSlots = typeof ops(this).freeSlots === "function" ? ops(this).freeSlots() : 0;
        return {
          status: "queued",
          jobId: job.jobId,
          queuePosition: position,
          freeSlots,
          role: job.role,
          slot: job.slot,
          engine: job.engine,
          modelId: job.modelId,
          sessionId: job.sessionId || "",
          logPath: job.logPath || "",
          text: `[QUEUED] Job ${job.jobId} (${job.role}:${job.slot || "default"}) is queued at position ${position} ` +
            `(freeSlots=${freeSlots}); not started yet. Stay in this turn and poll with agent_relay_poll(jobId="${job.jobId}") until it finishes.`,
        };
      },
    },
    public: {
      suspendWait(jobId, clientId, { wakeMode } = {}) {
        if (typeof jobId !== "string" || !/^[a-zA-Z0-9_-]{3,48}$/.test(jobId)) {
          return { ok: false, text: "Provide the exact jobId for suspend_wait." };
        }
        const wm = typeof wakeMode === "string" ? wakeMode : wakeMode?.wakeMode;
        const job = this.jobs.get(jobId);
        const snapshot = job || ops(this).readJobSnapshot(jobId);
        if (!snapshot || (clientId && snapshot.client?.clientId !== clientId)) {
          return { ok: false, text: `Job ${jobId} has no available result.` };
        }
        if (isManualStop(snapshot)) {
          return { ok: false, status: "interrupted", stopReason: "manual_stop", jobId,
            text: `[STOPPED] Job ${jobId}. ${MANUAL_STOP_ERROR}.` };
        }
        const doorbell = ops(this).doorbellCommand(jobId);
        const waiting = wm === "mcp_long_poll"
          ? { ok: true, status: "running", jobId,
              text: `[SUSPENDED_WAIT] Job ${jobId} is waiting for ACP background output. Stay in this turn and poll with agent_relay_poll(jobId="${jobId}") until completion.` }
          : { ok: true, status: "running", jobId, doorbell,
              text: `[SUSPENDED_WAIT] Job ${jobId} is waiting for ACP background output. Run the doorbell: ${doorbell}` };
        if (job?.suspended) return waiting;
        if (!job?.acpGeneration) {
          return { ok: false, text: snapshot.acpBackground || job?.acpEndReason
            ? ops(this).acpEndedMessage(snapshot)
            : "This job has no ACP background output to wait for." };
        }
        if (snapshot.status !== "completed") return { ok: false, text: `Job ${jobId} must have completed its ACP turn first.` };
        const running = ops(this).runningJobs();
        ops(this).syncProcessBudget?.();
        if (this.shuttingDown || running.length >= this.store.settings.maxConcurrency ||
          running.some((other) => other.sessionId === job.sessionId || other.requestedSessionId === job.sessionId) ||
          job.writerKeys?.some((key) => this.activeWriters.has(key))) {
          return { ok: false, text: "Job cannot suspend while its workspace is busy or task capacity is unavailable." };
        }
        const release = job.acpGeneration.acquire();
        if (!release) return { ok: false, text: ops(this).acpEndedMessage(job) };
        const now = Date.now();
        job.suspended = { release };
        for (const key of job.writerKeys || []) this.activeWriters.set(key, jobId);
        job.status = "running";
        job.finishedAt = null;
        job.lastActivityAt = job.lastCheckinAt = job.lastLongRunAt = now;
        job.stallAlert = job.longRunAlert = null;
        job.longRunDeferrals = job.gatekeeperNextJudgeAt = 0;
        ops(this).noteRealProgress(job);
        ops(this).startStallGatekeeper(job);
        ops(this).writeStatusSnapshot(job, { force: true });
        return waiting;
      },

      async poll(jobId, { waitSec, detail = "summary", onHeartbeat, clientId, maxWaitMs, wakeMode } = {}) {
        const budgetMs = Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : MAX_BLOCKING_WAIT_MS;
        const deadline = Date.now() + budgetMs;
        const live = this.jobs.get(jobId);
        const job = live || ops(this).readHandoffJob(jobId);
        if (clientId && job?.client?.clientId && job.client.clientId !== clientId) {
          return { status: "not_found", text: `Job ${jobId} has no available result.` };
        }
        if (job?.status === "interrupted") {
          const sid = job.sessionId ? ` · sessionId=${job.sessionId}` : "";
          const manual = isManualStop(job);
          const resume = manual ? "" : ` To resume, re-send the task with sessionId="${job.sessionId || ""}" and note it should check the current workspace diff first.`;
          return {
            status: "interrupted",
            jobId,
            sessionId: job.sessionId || "",
            ...(manual && { stopReason: "manual_stop" }),
            text: `${manual ? "[STOPPED]" : "[INTERRUPTED]"} Job ${jobId} (${job.role || "oracle"}:${job.slot || "default"}${sid}) — ${manual ? MANUAL_STOP_ERROR : job.error || CRASH_RECOVERY_ERROR}. Last step: ${job.lastSummary || "(none)"}.${resume}${job.worktreeNotice || ""}`,
          };
        }
        if (!live) {
          const text = job?.status === "completed" && ops(this).readFinalText(jobId);
          if (text) return { status: "completed", jobId, sessionId: job.sessionId, text: ops(this).trimOutputIfHuge(text, jobId) };
          return { status: "not_found", text: `Job ${jobId} has no available result.` };
        }
        if (job.status === "completed") {
          ops(this).flushAcpOutput(job);
          return job.result;
        }
        if (job.status === "failed") return { status: "failed", jobId, text: `Job ${jobId} failed: ${job.error}${job.worktreeNotice || ""}` };
        if (job.status === "queued") {
          if (waitSec === 0) return ops(this).queuedPollResult(job);
          const explicitMs = Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : budgetMs;
          const waitBudget = Math.max(0, Math.min(explicitMs, deadline - Date.now()));
          if (waitBudget > 0) {
            await new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                const idx = job.waiters.indexOf(wakeOnPromote);
                if (idx !== -1) job.waiters.splice(idx, 1);
                resolve();
              };
              const wakeOnPromote = () => { if (job.status !== "queued") finish(); };
              const timer = setTimeout(finish, waitBudget);
              job.waiters.push(wakeOnPromote);
            });
          }
          const after = this.jobs.get(jobId) || job;
          if (after.status === "interrupted") return this.poll(jobId, { waitSec: 0, detail, clientId, maxWaitMs, wakeMode });
          if (after.status === "completed") return after.result || this.poll(jobId, { waitSec: 0, detail, clientId, maxWaitMs, wakeMode });
          if (after.status !== "running") return ops(this).queuedPollResult(after);
          if (Date.now() >= deadline) {
            return ops(this).buildCheckinReport(after, "running_checkin", detail, undefined, { wakeMode });
          }
          return this.poll(jobId, {
            waitSec: Math.max(0.1, (deadline - Date.now()) / 1000), detail, onHeartbeat, clientId, maxWaitMs: Math.max(1, deadline - Date.now()), wakeMode,
          });
        }
        if (waitSec === 0) {
          return ops(this).buildCheckinReport(job, "manual_inspect", detail, undefined, { wakeMode });
        }
        job.lastCheckinAt = Date.now();
        let waiter;
        const waitPromise = new Promise((resolve) => {
          waiter = resolve;
          job.waiters.push(waiter);
        });
        return ops(this).waitWithCheckins(job, waitPromise, {
          explicitWaitSec: waitSec,
          deadline,
          detail,
          onHeartbeat,
          wakeMode,
        }).finally(() => {
          const index = job.waiters.indexOf(waiter);
          if (index !== -1) job.waiters.splice(index, 1);
        });
      },

      async pollMany(jobIds, { waitSec, detail = "summary", onHeartbeat, clientId, maxWaitMs, wakeMode } = {}) {
        const ids = [...new Set((jobIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
        if (ids.length === 0) {
          return { status: "not_found", text: "Provide jobId or non-empty jobIds." };
        }
        const budgetMs = Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : MAX_BLOCKING_WAIT_MS;
        if (ids.length === 1) {
          return this.poll(ids[0], { waitSec, detail, onHeartbeat, clientId, maxWaitMs: budgetMs, wakeMode });
        }

        const deadline = Date.now() + budgetMs;
        const explicitMs = waitSec && waitSec > 0 ? Math.min(waitSec * 1000, budgetMs) : budgetMs;
        const silentDue = (job) => job.stallAlert?.at > (job.lastCheckinAt || 0);
        const longRunReports = new Map();
        const isOwned = (job) => !clientId || !job?.client?.clientId || job.client.clientId === clientId;
        const activeSet = () =>
          ids.map((id) => this.jobs.get(id)).filter((j) => j && (j.status === "running" || j.status === "queued") && isOwned(j));
        const runningSet = () => activeSet().filter((j) => j.status === "running");

        if (waitSec !== 0 && activeSet().length > 0) {
          const waitBudget = Math.max(0, Math.min(explicitMs, deadline - Date.now()));
          await new Promise((resolve) => {
            let settled = false;
            let heartbeatTick = 0;
            const attached = [];
            const screeningJobs = new Set();
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              clearInterval(interval);
              for (const { job, fn } of attached) {
                const idx = job.waiters.indexOf(fn);
                if (idx !== -1) job.waiters.splice(idx, 1);
              }
              resolve();
            };
            const checkDone = () => {
              if (activeSet().length === 0) done();
            };
            for (const job of activeSet()) {
              const fn = () => checkDone();
              job.waiters.push(fn);
              attached.push({ job, fn });
            }
            const checkDue = (active) => {
              if (active.some(silentDue)) return done();
              for (const job of active) {
                if (screeningJobs.has(job) || job.status !== "running") continue;
                const screening = ops(this).screenLongRun(job);
                if (!screening) continue;
                screeningJobs.add(job);
                void screening.then((wake) => {
                  screeningJobs.delete(job);
                  if (settled || !wake) return;
                  if (silentDue(job)) return done();
                  const report = ops(this).takeLongRun(job);
                  if (report) {
                    longRunReports.set(job, report);
                    done();
                  }
                });
              }
            };
            const timer = setTimeout(done, waitBudget);
            const interval = setInterval(() => {
              if (settled) return;
              const active = activeSet();
              if (active.length === 0) return done();
              heartbeatTick++;
              if (heartbeatTick % 5 === 0 && onHeartbeat) {
                try {
                  onHeartbeat(heartbeatTick, `${runningSet().length}/${ids.length} parallel jobs running`);
                } catch {}
              }
              checkDue(runningSet());
            }, 3000);
            checkDue(runningSet());
          });
        }

        const sections = [];
        let anyRunning = false;
        let anyQueued = false;
        let allFailed = true;
        for (const id of ids) {
          const job = this.jobs.get(id);
          if (!job || !isOwned(job)) {
            const result = await this.poll(id, { waitSec: 0, clientId, maxWaitMs: budgetMs, wakeMode });
            if (result.status === "completed") allFailed = false;
            sections.push(`=== Job ${id} (${result.status}) ===\n${result.text}`);
            continue;
          }
          if (job.status === "completed") {
            ops(this).flushAcpOutput(job);
            allFailed = false;
            sections.push(`=== Job ${id} (${job.role}:${job.slot} · completed) ===\n${job.result?.text || ""}`);
          } else if (job.status === "failed") {
            sections.push(`=== Job ${id} (${job.role}:${job.slot} · failed) ===\nJob ${id} failed: ${job.error}${job.worktreeNotice || ""}`);
          } else if (job.status === "interrupted") {
            sections.push(
              `=== Job ${id} (${job.role}:${job.slot} · interrupted) ===\nJob ${id} was interrupted: ${job.error || "Host/MCP exited while running"}${job.sessionId ? ` (sessionId=${job.sessionId})` : ""}${job.worktreeNotice || ""}`
            );
          } else if (job.status === "queued") {
            anyQueued = true;
            allFailed = false;
            sections.push(`=== Job ${id} (${job.role}:${job.slot} · queued) ===\n${ops(this).queuedPollResult(job).text}`);
          } else {
            anyRunning = true;
            allFailed = false;
            const silent = waitSec !== 0 && silentDue(job);
            const screening = longRunReports.get(job) ?? (waitSec === 0 || silent ? null : ops(this).takeLongRun(job));
            const reason = waitSec === 0 ? "manual_inspect"
              : screening ? "long_run_checkin" : silent ? "silent_checkin" : "running_checkin";
            job.lastCheckinAt = Date.now();
            const report = await ops(this).buildCheckinReport(job, reason, detail, screening, { wakeMode });
            sections.push(`=== Job ${id} (${job.role}:${job.slot} · running) ===\n${report.text}`);
          }
        }
        return {
          status: anyRunning ? "running_checkin" : anyQueued ? "queued" : allFailed ? "failed" : "completed",
          jobIds: ids,
          text: sections.join("\n\n"),
        };
      },
    },
  };
}
