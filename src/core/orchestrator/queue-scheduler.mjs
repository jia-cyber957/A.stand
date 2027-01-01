import crypto from "node:crypto";
import path from "node:path";
import { initialLongRunGoal } from "../gatekeeper.mjs";
import { jobLogPath } from "../store/job-files.mjs";
import { admissionContext, canonicalEntryConcurrencyKey, cliConcurrencyBucket, sanitizeConversationId } from "./admission.mjs";

export const MAX_QUEUED_JOBS = 20;

export function createQueueSchedulerMethods(ops) {
  return {
    private: {
      buildQueueSummary() {
        const running = ops(this).runningJobs();
        const queued = ops(this).queuedJobs();
        const callers = new Map();
        for (const j of [...running, ...queued]) {
          const clientId = j.client?.clientId || "default";
          if (!callers.has(clientId)) {
            callers.set(clientId, {
              clientId,
              clientName: j.client?.clientLabel || j.client?.clientName || clientId,
              running: 0,
              queued: 0,
            });
          }
          const row = callers.get(clientId);
          if (j.status === "running") row.running += 1;
          else if (j.status === "queued") row.queued += 1;
        }
        return {
          freeSlots: Math.max(0, (this.store.settings.maxConcurrency || 1) - running.length - this.pendingAdmissions.size),
          runningCount: running.length,
          queuedCount: queued.length,
          queueLimit: MAX_QUEUED_JOBS,
          callerOccupancy: [...callers.values()],
        };
      },

      activeQueueJobs() {
        return [...ops(this).runningJobs(), ...ops(this).queuedJobs()];
      },

      enqueueQueuedJob({ args, launch, blockResult, clientAttribution, idempotency, wakeMode, maxWaitMs, requestHash, release }) {
        this.queuedRunners ??= new Map();
        const queuedNow = ops(this).queuedJobs();
        if (queuedNow.length >= MAX_QUEUED_JOBS) {
          release({});
          return {
            blocked: true,
            status: "queue_full",
            code: "QUEUE_FULL",
            text: `[QUEUE_FULL] A.stand job queue is full (${MAX_QUEUED_JOBS}/${MAX_QUEUED_JOBS} queued jobs). ` +
              "Wait for running jobs to finish or poll them with agent_relay_poll before dispatching more.",
          };
        }

        const now = Date.now();
        let jobId = `job_${crypto.randomBytes(4).toString("hex")}`;
        while (this.jobs.has(jobId)) jobId = `job_${crypto.randomBytes(4).toString("hex")}`;
        this.queueSeq = Math.max(this.queueSeq || 0, ...[...this.jobs.values()].map((j) => j.queueSeq || 0)) + 1;
        const role = args.role || "oracle";
        const slot = String(args.slot || "default").trim() || "default";
        const prompt = args.prompt || args.instructions || "";
        const modelId = blockResult.modelId || args.modelId || "";
        const catalogModel = modelId ? this.store.getModelById?.(modelId) : null;
        const channelId = blockResult.channelId || catalogModel?.channelId || "";
        const engine = blockResult.engine || catalogModel?.engine || "";
        const queueKey = blockResult.queueKey || "";
        const concurrencyBucket = blockResult.concurrencyBucket ||
          (modelId ? cliConcurrencyBucket({ id: modelId, channelId, queueKey }).key : canonicalEntryConcurrencyKey(catalogModel || {}));
        const conversationId = sanitizeConversationId(args.conversationId);
        const taskSummary = String(prompt || args.title || "").replace(/\s+/g, " ").trim().slice(0, 1200);
        let modelDisplayName = catalogModel?.name || modelId || engine || "queued";
        try { if (catalogModel) modelDisplayName = ops(this).displayModelName(catalogModel) || modelDisplayName; } catch {}

        const job = {
          jobId, role, slot,
          title: String(args.title || "").replace(/\s+/g, " ").trim().slice(0, 60) || taskSummary.slice(0, 48) || jobId,
          cwd: path.resolve(args.cwd || process.cwd()),
          promptPreview: String(prompt || "").trim().slice(0, 4000),
          longRunGoal: initialLongRunGoal(prompt || taskSummary),
          taskSummary,
          ...(conversationId && { conversationId }),
          ...(clientAttribution && { client: clientAttribution }),
          ...(idempotency || {}),
          requestHash,
          selectionMode: "smart",
          requestedEffort: args.effort || this.store.settings.roles?.[role]?.effort || "medium",
          appliedEffort: "",
          engine,
          modelId,
          modelDisplayName,
          channelName: catalogModel?.channelName || "",
          concurrencyBucket,
          ...(channelId && { channelId }),
          ...(queueKey && { queueKey }),
          sessionId: typeof args.sessionId === "string" ? args.sessionId.trim() : "",
          status: "queued",
          queuedAt: now,
          queueSeq: this.queueSeq,
          queuePosition: queuedNow.length + 1,
          startedAt: now,
          lastActivityAt: now,
          lastCheckinAt: now,
          lastLongRunAt: now,
          lastSummary: "",
          logPath: jobLogPath(this.store, jobId),
          outputPath: ops(this).outputPath(jobId),
          activities: [],
          result: null,
          error: null,
          waiters: [],
          writerKeys: [],
          originalCwd: path.resolve(args.cwd || process.cwd()),
          sandbox: args.sandbox || "workspace-write",
        };
        const logHeader = `[${new Date(now).toISOString()}] Job ${jobId} queued (${role}:${slot}, cwd=${job.cwd}, position=${job.queuePosition})\n`;
        const self = this;
        const startThunk = (queuedJob) => ops(self).executePromotedJob(queuedJob, launch, {
          clientAttribution, idempotency, wakeMode, maxWaitMs, requestHash,
        });
        try {
          ops(this).persistInitialJob(job, logHeader, {});
          this.jobs.set(jobId, job);
          this.queuedRunners.set(jobId, startThunk);
        } catch (err) {
          this.queuedRunners.delete(jobId);
          this.jobs.delete(jobId);
          release({});
          throw err;
        }
        // Release pendingAdmissions & bind idempotency/active-request indexes to this jobId immediately.
        release({ jobId });
        ops(this).emitStateChange("job_status", { jobId });
        return {
          status: "queued",
          jobId,
          role,
          slot,
          engine: job.engine,
          modelId: job.modelId,
          queuePosition: job.queuePosition,
          queueLimit: MAX_QUEUED_JOBS,
          freeSlots: ops(this).freeSlots(),
          logPath: job.logPath,
          outputPath: job.outputPath,
          sessionId: job.sessionId || "",
          ...(conversationId && { conversationId }),
          text: ops(this).asyncLaunchText(
            `[Queued] Job ${jobId} (${role}:${slot} · ${job.engine || "model"}) queued at position ${job.queuePosition}/${MAX_QUEUED_JOBS} ` +
              `(concurrency full, freeSlots=${ops(this).freeSlots()}; not started yet).`,
            job, [], wakeMode),
        };
      },

      async executePromotedJob(job, launch, { clientAttribution, idempotency, wakeMode, maxWaitMs, requestHash }) {
        if (job.status !== "queued" || this.shuttingDown) return { promoted: false };
        try {
          const launched = await admissionContext.run(
            { promotingJob: job, requestHash: requestHash || job.requestHash, wakeMode },
            () => launch({
              waitSec: 0,
              deadline: Date.now() + (Number.isFinite(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : 120_000),
              clientAttribution,
              idempotency,
              release: () => {},
              wakeMode,
              maxWaitMs,
              promotingJob: job,
            })
          );
          if (job.status === "queued" && launched?.blocked &&
              ["invalid_model_choice", "no_enabled_models", "unsafe_resume"].includes(launched.status)) {
            ops(this).markJobTerminal(job, "failed", launched.text || `Queued job blocked: ${launched.status}`);
            for (const w of job.waiters || []) { try { w(); } catch {} }
            job.waiters = [];
            return { promoted: false, terminal: true };
          }
        } catch (err) {
          if (err?.code === "GLOBAL_CAPACITY_FULL") return { promoted: false };
          if (job.status === "queued") {
            ops(this).markJobTerminal(job, "failed", `Promotion failed: ${err?.message || String(err)}`);
            for (const w of job.waiters || []) { try { w(); } catch {} }
            job.waiters = [];
            return { promoted: false, terminal: true };
          }
          return { promoted: false };
        }
        if (job.status !== "queued") {
          this.queuedRunners?.delete(job.jobId);
          return { promoted: true };
        }
        return { promoted: false };
      },

      scheduleQueueDrain() {
        if (this.shuttingDown || this.queueDrainScheduled) return;
        this.queueDrainScheduled = true;
        queueMicrotask(() => {
          this.queueDrainScheduled = false;
          if (this.shuttingDown) return;
          ops(this).drainQueuedJobs().catch(() => {});
        });
      },

      async drainQueuedJobs() {
        if (this.shuttingDown || this.queueDraining) return;
        this.queueDraining = true;
        try {
          for (let round = 0; round < MAX_QUEUED_JOBS * 2 && !this.shuttingDown; round++) {
            if (ops(this).freeSlots() <= 0) break;
            const queued = ops(this).queuedJobs();
            if (!queued.length) break;
            let progressed = false;
            for (const job of queued) {
              if (this.shuttingDown || ops(this).freeSlots() <= 0) break;
              if (job.status !== "queued") continue;
              const runner = this.queuedRunners?.get(job.jobId);
              if (typeof runner !== "function") continue;
              let outcome;
              try {
                outcome = await runner(job);
              } catch (err) {
                if (job.status === "queued") {
                  ops(this).markJobTerminal(job, "failed", err?.message || String(err));
                  for (const w of job.waiters || []) { try { w(); } catch {} }
                  job.waiters = [];
                }
                outcome = { terminal: true };
              }
              if (outcome?.promoted || outcome?.terminal || job.status !== "queued") {
                progressed = true;
                break;
              }
              // Temporarily blocked (workspace/session lock, entry cap, strategy gate):
              // skip and give later FIFO jobs a chance so one blocked session never starves others.
            }
            if (!progressed) break;
          }
        } finally {
          this.queueDraining = false;
        }
      },
    },
  };
}
