import { sanitizeHandoffText } from "../gatekeeper.mjs";
import * as files from "../store/job-files.mjs";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";

const MAX_INLINE_TEXT = 24_000;
const STATUS_WRITE_THROTTLE_MS = 2_500;

export function createJobPersistenceMethods(ops) {
  return {
    readJobSnapshot(jobId) {
      return files.readJobSnapshot(this.store, jobId);
    },

    findSessionWorktree(sessionId, cwd) {
      return files.findSessionWorktree(this.store, sessionId, cwd);
    },

    readJobEvents(jobId) {
      return files.readJobEvents(this.store, jobId);
    },

    saveJobEvents(job) {
      try { files.writeJobEvents(this.store, job.jobId, job.promptPreview || "", job.activities || []); } catch {}
    },

    readFinalText(jobId) {
      return files.readJobText(files.jobOutputPath(this.store, jobId));
    },

    outputPath(jobId) {
      return files.jobOutputPath(this.store, jobId);
    },

    exportHandoffLog(job) {
      return files.exportHandoffLog(this.store, job);
    },

    buildStatusSnapshot(job, status = job.status) {
      const terminal = !["running", "queued"].includes(status);
      const endTs = terminal ? job.finishedAt || Date.now() : Date.now();
      const lastActivity = job.activities?.[job.activities.length - 1];
      const meaningful = lastMeaningfulAction(job.activities, RECOVER_ACTION_TEXT_MAX);
      return {
        jobId: job.jobId,
        role: job.role,
        slot: job.slot,
        title: job.title || "",
        cwd: job.cwd || "",
        originalCwd: job.originalCwd || job.cwd || "",
        sessionId: job.sessionId || "",
        engine: job.engine,
        sandbox: job.sandbox || "",
        taskSummary: sanitizeHandoffText(job.taskSummary || job.promptPreview || "", 1200),
        modelId: job.modelId || "",
        modelDisplayName: ops(this).formatJobModelDisplay(job),
        resolvedModel: job.resolvedModel || "",
        ...(job.channelName && { channelName: job.channelName }),
        status,
        pid: process.pid,
        lang: this.store.settings.lang === "en" ? "en" : "zh",
        startedAt: job.startedAt,
        updatedAt: Date.now(),
        lastActivityAt: job.lastActivityAt || job.startedAt,
        lastLongRunAt: job.lastLongRunAt || job.startedAt,
        longRunDeferrals: job.longRunDeferrals || 0,
        longRunAlert: job.longRunAlert || null,
        gatekeeperArmed: ops(this).isGatekeeperArmed(),
        hitRate: job.hitRate ?? null,
        contextPct: job.contextPct ?? null,
        lastSummary: sanitizeHandoffText(job.lastSummary || lastActivity?.summary || "", 240),
        lastAction: meaningful,
        finishedAt: terminal ? endTs : null,
        ...(job.queuedAt !== undefined && { queuedAt: job.queuedAt }),
        ...(job.queuePosition !== undefined && { queuePosition: job.queuePosition }),
        elapsedSec: Number(((endTs - job.startedAt) / 1000).toFixed(1)),
        error: job.error || null,
        ...(job.stopReason && { stopReason: job.stopReason }),
        stallAlert: job.stallAlert || null,
        managedSilence: true,
        logPath: job.logPath || "",
        outputPath: job.outputPath || "",
        ...(job.suspended && { suspended: true }),
        ...((job.acpGeneration || job.acpEndReason) && { acpBackground: true }),
        outputChars: job.outputChars ?? 0,
        charCount: job.outputChars ?? 0,
        ...(job.fallbackChain?.length && { fallbackChain: job.fallbackChain }),
        ...(job.rotation && { rotation: job.rotation }),
        ...(job.failureClass && { failureClass: job.failureClass }),
        ...(job.outputVersion && { outputVersion: job.outputVersion }),
        // Durable handoff fields: lets the Lead recover/ACK exact jobs without guessing.
        ...(job.conversationId && { conversationId: job.conversationId }),
        ...(job.client && { client: job.client }),
        ...(job.idempotencyKey && { idempotencyKey: job.idempotencyKey, idempotencyScope: job.idempotencyScope }),
        ...(job.worktree && { worktree: job.worktree }),
        ...(job.worktreeNotice && { worktreeNotice: job.worktreeNotice }),
      };
    },

    writeStatusSnapshot(job, { force = false, required = false, status = job.status, initial } = {}) {
      const now = Date.now();
      if (!force && job.statusFileAt && now - job.statusFileAt < STATUS_WRITE_THROTTLE_MS) return;
      try {
        const snapshot = ops(this).buildStatusSnapshot(job, status);
        if (initial) files.createJobFiles(this.store, snapshot, initial.logHeader, initial.checkpoint);
        else files.writeJobSnapshot(this.store, snapshot);
        job.statusGatekeeperArmed = snapshot.gatekeeperArmed;
        job.statusFileAt = now;
        if (!required) ops(this).emitStateChange("job_status", { jobId: job.jobId });
      } catch (err) {
        if (required) throw err;
      }
    },

    persistInitialJob(job, logHeader, { checkpoint, wt } = {}) {
      const { jobId } = job;
      try {
        ops(this).writeStatusSnapshot(job, { force: true, required: true, initial: { logHeader, checkpoint } });
      } catch (err) {
        if (wt) ops(this).finalizeWorktree(job, wt);
        throw new Error(`Could not persist initial state for job ${jobId}: ${err?.message || err}${job.worktreeNotice || ""}`, { cause: err });
      }
    },

    saveJobOutput(job) {
      const text = job.finalText || job.result?.text;
      if (typeof text === "string" && text) {
        try {
          job.outputPath = files.writeJobOutput(this.store, job.jobId, text);
          job.outputVersion = (job.outputVersion || 0) + 1;
          return true;
        } catch {} // Keep any previously published output and its version.
      }
      // A preallocated path is not evidence that a file was actually published.
      if (job.outputPath && !files.hasJobOutput(this.store, job.jobId)) delete job.outputPath;
      return false;
    },

    trimOutputIfHuge(text, jobId) {
      if (!text || text.length <= MAX_INLINE_TEXT) return text;
      // Full transcript is always persisted to outputs/<jobId>.txt when the job finishes.
      const outFile = ops(this).outputPath(jobId);
      const head = text.slice(0, 12_000);
      const tail = text.slice(-4_000);
      return `${head}\n\n...[truncated ${text.length - 16_000} chars — full output saved to ${outFile}]...\n\n${tail}`;
    },
  };
}
