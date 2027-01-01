import { releaseJobWriters } from "./admission.mjs";
import { processBudget } from "../../engines/acp-base/pool.mjs";
import { mountedEngine } from "../../engines/gateway/mount.mjs";
import { summarizeJobPerf } from "./perf.mjs";
import { formatMappedDriveSandboxHint } from "./worktree.mjs";
import { outputPreview } from "../../engines/acp-base/output.mjs";

export const CRASH_RECOVERY_ERROR = "Host/MCP exited while job was running";
export const MANUAL_STOP_ERROR = "Stopped manually";

export const isManualStop = (job) => job.stopReason === "manual_stop" || job.interruptRequested === true || /stopped manually|manual stop/i.test(job.error || "");

export function createJobLifecycleMethods(ops) {
  return {
    private: {
      markJobTerminal(job, status, error = "") {
        ops(this).flushAcpOutput(job);
        if (job.suspended) {
          const { release } = job.suspended;
          delete job.suspended;
          release();
          releaseJobWriters(this.activeWriters, job);
        }
        job.status = status;
        job.stopGatekeeper?.();
        if (status === "interrupted" && (job.interruptRequested || job.stopReason === "manual_stop")) job.stopReason = "manual_stop";
        if (status === "failed") {
          const { role, engine, cwd, activities } = job;
          const hint = formatMappedDriveSandboxHint({ platform: process.platform, role, engine, cwd, activities, errorText: error });
          if (hint) error = error ? `${error}\n\n${hint}` : hint;
        }
        job.error = status === "interrupted" && job.stopReason === "manual_stop" ? MANUAL_STOP_ERROR : error || null;
        job.finishedAt = Date.now();
        delete job.streamCounts;
        for (const activity of job.activities || []) {
          if (activity.status === "running") activity.status = "interrupted";
        }
        ops(this).saveJobOutput(job);
        ops(this).saveJobEvents(job);
        ops(this).writeStatusSnapshot(job, { force: true, status });
        if (!this.shuttingDown && job.quotaTarget) {
          this.quotaScheduler?.postJob(job.quotaTarget, job.quotaTarget.profileId);
        }
        if (!job.perfRecorded && typeof this.telemetry?.recordJobPerf === "function") {
          job.perfRecorded = true;
          try {
            this.telemetry.recordJobPerf(summarizeJobPerf(job));
          } catch {}
        }
        this.queuedRunners?.delete(job.jobId);
        if (!this.shuttingDown) ops(this).scheduleQueueDrain?.();
      },

      finishSuspendedJob(job, status, error) {
        if (!job.suspended) return;
        const manual = isManualStop(job);
        ops(this).markJobTerminal(job, manual ? "interrupted" : status, manual ? MANUAL_STOP_ERROR : error);
        for (const wake of job.waiters) wake();
        job.waiters = [];
        if (!this.shuttingDown) ops(this).scheduleQueueDrain?.();
      },

      receiveAcpOutput(job, event) {
        if (event.type === "ready") {
          job.acpGeneration = event.generation;
          return;
        }
        if (event.generation !== job.acpGeneration) return;
        if (event.type === "end") {
          ops(this).flushAcpOutput(job);
          job.acpEndReason = event.reason;
          delete job.acpGeneration;
          ops(this).finishSuspendedJob(job, "failed", ops(this).acpEndedMessage(job));
          return;
        }
        if (job.status !== "completed" && !job.suspended) return;
        if (event.type === "activity") {
          if (job.suspended) ops(this).recordActivity(job, event.activity);
          return;
        }
        job.acpLateOutput = (job.acpLateOutput || "") + event.text;
        job.outputChars = (job.outputChars || 0) + event.text.length;
        job.lastActivityAt = Date.now();
        if (job.suspended) {
          job.stallAlert = null;
          ops(this).noteRealProgress(job);
        }
        if (!job.acpOutputTimer) {
          job.acpOutputTimer = setTimeout(() => ops(this).flushAcpOutput(job), 100);
          job.acpOutputTimer.unref();
        }
      },

      flushAcpOutput(job) {
        clearTimeout(job.acpOutputTimer);
        delete job.acpOutputTimer;
        const late = job.acpLateOutput || "";
        if (!job.result || late.length === job.acpWrittenChars || !late) return;
        job.acpBaseOutput ??= job.finalText || job.result.text;
        const footer = /\n\n\[A\.stand ·[^\n]+\]$/.exec(job.acpBaseOutput);
        const split = footer?.index ?? job.acpBaseOutput.length;
        job.finalText = job.acpBaseOutput.slice(0, split) + "\n\n" + late + job.acpBaseOutput.slice(split);
        job.result.text = ops(this).trimOutputIfHuge(job.finalText, job.jobId);
        if (!ops(this).saveJobOutput(job)) return;
        job.acpWrittenChars = late.length;
        const summary = late.trim().slice(-140);
        ops(this).appendJobLog(job, { id: "acp_background_output", type: "output", kind: "output",
          status: "done", title: summary, summary, ...outputPreview(late) });
        ops(this).saveJobEvents(job);
        ops(this).writeStatusSnapshot(job, { force: true });
      },

      runningJobs() {
        return Array.from(this.jobs.values()).filter((j) => j.status === "running");
      },

      queuedJobs() {
        return Array.from(this.jobs.values())
          .filter((j) => j.status === "queued")
          .sort((a, b) => ((a.queueSeq || 0) - (b.queueSeq || 0)) || ((a.queuedAt || 0) - (b.queuedAt || 0)))
          .map((j, index) => { j.queuePosition = index + 1; return j; });
      },

      freeSlots() {
        return Math.max(0, (this.store.settings.maxConcurrency || 1) - ops(this).runningJobs().length - (this.pendingAdmissions?.size || 0));
      },

      pruneFinishedJobs() {
        if (this.jobs.size <= 50) return;
        const cutoff = Date.now() - 60 * 60 * 1000;
        for (const [id, j] of this.jobs.entries()) {
          if (j.status !== "running" && j.status !== "queued" && (j.finishedAt || j.startedAt) < cutoff) {
            this.jobs.delete(id);
          }
        }
      },

      emitStateChange(reason = "orchestrator_state", extra = {}) {
        for (const fn of this.stateListeners) {
          try {
            fn({ reason, ts: Date.now(), ...extra });
          } catch {}
        }
      },
    },
    public: {
      async stopJob(jobId) {
        const job = this.jobs.get(jobId);
        if (job?.status === "queued") {
          this.queuedRunners?.delete(jobId);
          job.interruptRequested = true;
          job.stopReason = "manual_stop";
          ops(this).markJobTerminal(job, "interrupted", MANUAL_STOP_ERROR);
          for (const wake of job.waiters || []) { try { wake(); } catch {} }
          job.waiters = [];
          ops(this).emitStateChange("job_status", { jobId });
          if (!this.shuttingDown) ops(this).scheduleQueueDrain?.();
          return { ok: true, status: "interrupted", text: `Cancelled queued job ${jobId} (${MANUAL_STOP_ERROR}).` };
        }
        if (!job || job.status !== "running") {
          return { ok: false, text: `Job ${jobId} is not running.` };
        }
        const engine = mountedEngine(job) || ops(this).getEngine(job.engine);
        const model = this.store.getModelById(job.modelId);
        job.interruptRequested = true;
        job.stopReason = "manual_stop";
        job.error = MANUAL_STOP_ERROR;
        ops(this).recordActivity(job, { type: "interrupt", summary: "Interrupt requested" });
        ops(this).writeStatusSnapshot(job, { force: true });
        if (job.suspended) {
          job.acpGeneration?.cancel();
          ops(this).finishSuspendedJob(job, "interrupted", MANUAL_STOP_ERROR);
          job.acpGeneration?.end("stopped");
          return { ok: true, text: `Stopped suspended job ${jobId}.` };
        }
        if (job.sessionId) {
          const teardownCheck = job.teardownCheck ??= (async () => {
            try {
              const result = await engine?.interruptTurn?.(job.sessionId, model);
              if (result?.verified === false) job.teardownUnverified = true;
            } catch {}
          })();
          await teardownCheck;
          if (job.teardownCheck === teardownCheck) delete job.teardownCheck;
        }
        if (!this.shuttingDown) ops(this).scheduleQueueDrain?.();
        return { ok: true, text: `Interrupt sent to job ${jobId}.` };
      },

      async shutdown() {
        this.shuttingDown = true;
        this.watermarkGuard?.stop();
        if (this.watermarkGuard && processBudget.watermarkGuard === this.watermarkGuard) {
          processBudget.attachWatermarkGuard(null);
        }
        const targets = [
          ["model cooldown probes", this.modelCooldowns],
          ...Object.entries(this.engines),
          ...[...this.extensibleEngines].map(([id, entry]) => [id, entry.engine]),
        ];
        const stops = targets.map(async ([, target]) => target.shutdown?.());
        const settledStops = Promise.allSettled(stops);
        const engineStops = new Map(targets.map(([id], index) => [id, stops[index]]));
        for (const job of this.jobs.values()) {
          if (job.status === "queued") {
            this.queuedRunners?.delete(job.jobId);
            job.interruptRequested = true;
            job.stopReason = "manual_stop";
            ops(this).markJobTerminal(job, "interrupted", MANUAL_STOP_ERROR);
            for (const wake of job.waiters || []) { try { wake(); } catch {} }
            job.waiters = [];
            continue;
          }
          if (job.status !== "running") continue;
          const stop = engineStops.get(job.engine);
          if (job.worktree && stop) {
            const verify = stop.then((result) => {
              if (result?.verified === false) job.teardownUnverified = true;
            }, () => { job.teardownUnverified = true; });
            job.teardownCheck = Promise.all([job.teardownCheck, verify]);
          }
          ops(this).markJobTerminal(job, "interrupted", job.error || CRASH_RECOVERY_ERROR);
        }
        const settled = await settledStops;
        // Dispose only after every engine stop settled: an unverified close that lands during
        // shutdown must not re-arm a quarantine timer after the pool has been disposed.
        processBudget.dispose();
        const unverified = [];
        const errors = [];
        for (const [index, result] of settled.entries()) {
          const [name] = targets[index];
          if (result.status === "rejected") errors.push(`${name}: ${result.reason?.message ?? String(result.reason)}`);
          else if (result.value?.verified === false) unverified.push(name);
        }
        return { ok: errors.length === 0 && unverified.length === 0, unverified, errors };
      },

      // ---- Lightweight state-change emitter (SSE consumers subscribe here) ----
      subscribe(fn) {
        if (typeof fn !== "function") return () => {};
        this.stateListeners.add(fn);
        return () => this.stateListeners.delete(fn);
      },
    },
  };
}
