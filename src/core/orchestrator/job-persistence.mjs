import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sanitizeHandoffText } from "../gatekeeper.mjs";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";

const MAX_INLINE_TEXT = 24_000;
const STATUS_WRITE_THROTTLE_MS = 2_500;

export function writeAtomicJson(target, value, { identify = false } = {}) {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    const stat = identify ? fs.statSync(tmp) : null;
    fs.renameSync(tmp, target);
    return stat;
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function safeReadCheckpoint(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function createJobPersistenceMethods(ops) {
  return {
    statusPath(jobId) {
      return path.join(this.store.dataDir, "jobs", `${jobId}.status.json`);
    },

    readJobSnapshot(jobId) {
      return safeReadCheckpoint(ops(this).statusPath(jobId));
    },

    /**
     * Recover the worktree identity for a persisted session that predates the session-record
     * worktree field. Only an exact sessionId match is accepted, so an unrelated job can never
     * be attached to the continuation. The newest matching checkpoint wins.
     */
    findSessionWorktree(sessionId, cwd = "") {
      const id = String(sessionId || "").trim();
      if (!id) return null;
      const dir = path.join(this.store.dataDir, "jobs");
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return null; }
      const wanted = cwd ? path.resolve(cwd) : "";
      let checked = 0;
      let best = null;
      for (const name of names) {
        if (!name.endsWith(".status.json") || ++checked > 500) continue;
        const snap = safeReadCheckpoint(path.join(dir, name));
        if (!snap?.worktree?.branch || snap.sessionId !== id) continue;
        if (wanted) {
          const paths = [snap.cwd, snap.worktree.effectiveCwd, snap.worktree.worktreeRoot]
            .filter((value) => typeof value === "string" && value)
            .map((value) => path.resolve(value));
          if (!paths.includes(wanted)) continue;
        }
        const updatedAt = Number(snap.updatedAt || snap.startedAt || 0);
        if (!best || updatedAt >= best.updatedAt) best = { worktree: snap.worktree, updatedAt };
      }
      return best?.worktree || null;
    },

    eventsPath(jobId) {
      return path.join(this.store.dataDir, "jobs", `${jobId}.events.json`);
    },

    readJobEvents(jobId) {
      try {
        const record = JSON.parse(fs.readFileSync(ops(this).eventsPath(jobId), "utf8"));
        return Array.isArray(record?.activities) ? record : null;
      } catch {
        return null;
      }
    },

    saveJobEvents(job) {
      try {
        writeAtomicJson(ops(this).eventsPath(job.jobId), { prompt: job.promptPreview || "", activities: job.activities || [] });
      } catch {}
    },

    readFinalText(jobId) {
      try {
        return fs.readFileSync(ops(this).outputPath(jobId), "utf8");
      } catch {
        return "";
      }
    },

    outputPath(jobId) {
      return path.join(this.store.dataDir, "outputs", `${jobId}.txt`);
    },

    exportHandoffLog(job) {
      const dir = path.join(this.store.dataDir, "handoff-logs");
      const target = path.join(dir, `${job.jobId}.log`);
      const tmp = `${target}.${randomUUID()}.tmp`;
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.lstatSync(dir).isDirectory()) throw new Error("The handoff-logs path must be a directory.");
      try {
        // Publish a transcript copy without following or overwriting any pre-existing file link.
        fs.copyFileSync(job.logPath, tmp, fs.constants.COPYFILE_EXCL);
        fs.renameSync(tmp, target);
        return target;
      } finally {
        try { fs.unlinkSync(tmp); } catch {}
      }
    },

    buildStatusSnapshot(job, status = job.status) {
      const terminal = status !== "running";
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
        modelDisplayName: job.modelDisplayName || job.engine,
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

    // Atomic tmp+rename so wait-job.mjs never observes a half-written snapshot.
    writeStatusSnapshot(job, { force = false, required = false, status = job.status } = {}) {
      const now = Date.now();
      if (!force && job.statusFileAt && now - job.statusFileAt < STATUS_WRITE_THROTTLE_MS) return;
      try {
        const target = ops(this).statusPath(job.jobId);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const snapshot = ops(this).buildStatusSnapshot(job, status);
        const stat = writeAtomicJson(target, snapshot, { identify: true });
        ops(this).cacheJobSnapshot(job.jobId, target, snapshot, stat);
        job.statusGatekeeperArmed = snapshot.gatekeeperArmed;
        job.statusFileAt = now;
        if (!required) ops(this).emitStateChange("job_status", { jobId: job.jobId });
      } catch (err) {
        if (required) throw err;
      }
    },

    persistInitialJob(job, logHeader, { checkpoint, wt } = {}) {
      const { jobId, logPath } = job;
      const statusPath = ops(this).statusPath(jobId);
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.writeFileSync(logPath, logHeader, "utf8");
        ops(this).writeStatusSnapshot(job, { force: true, required: true });
        if (checkpoint) {
          const target = ops(this).statusPath(checkpoint.jobId);
          const snapshot = { ...checkpoint, resumedBy: jobId };
          const stat = writeAtomicJson(target, snapshot, { identify: true });
          ops(this).cacheJobSnapshot(checkpoint.jobId, target, snapshot, stat);
        }
      } catch (err) {
        for (const file of [logPath, statusPath]) {
          try { fs.unlinkSync(file); } catch {}
        }
        ops(this).cacheJobSnapshot(jobId);
        if (wt) ops(this).finalizeWorktree(job, wt);
        throw new Error(`Could not persist initial state for job ${jobId}: ${err?.message || err}${job.worktreeNotice || ""}`, { cause: err });
      }
    },

    saveJobOutput(job) {
      const text = job.finalText || job.result?.text;
      if (typeof text !== "string" || !text) {
        // #50: dispatch pre-fills job.outputPath with the future outputs/<jobId>.txt path.
        // Nothing was persisted, so clear that preset — otherwise the terminal snapshot
        // (outputPath: job.outputPath || "") would still fabricate a non-existent file.
        if (job.outputPath && !fs.existsSync(job.outputPath)) delete job.outputPath;
        return;
      }
      const outFile = ops(this).outputPath(job.jobId);
      const tmp = `${outFile}.${process.pid}.tmp`;
      try {
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(tmp, text, "utf8");
        fs.renameSync(tmp, outFile);
        job.outputPath = outFile;
        job.outputVersion = (job.outputVersion || 0) + 1;
        return true;
      } catch {
        if (job.outputPath && !fs.existsSync(job.outputPath)) delete job.outputPath;
        return false;
      } finally {
        try { fs.rmSync(tmp, { force: true }); } catch {}
      }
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
