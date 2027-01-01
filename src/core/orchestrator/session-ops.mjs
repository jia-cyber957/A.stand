import { mountedEngine } from "../../engines/gateway/mount.mjs";
import { PLUGIN_VERSION } from "../constants.mjs";
import { formatDoctorReport, runEnvironmentDoctor } from "../doctor.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { executionCapabilities } from "../downstream/execution.mjs";
import { refreshQueueQuotas } from "./strategy-sync.mjs";
import { MAX_SOFT_STEER_ROUNDS } from "./ask-turn.mjs";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { recommendMaxConcurrency } from "../system-budget.mjs";
import { processBudget } from "../../engines/acp-base/pool.mjs";

async function cancelForSteer(engine, sessionId, model) {
  try {
    const result = await engine.interruptTurn(sessionId, model);
    if (result === false || result?.verified === false || result?.exited === false) {
      return { cancelled: false, reason: "The adapter could not confirm cancellation of the active turn." };
    }
    return { cancelled: true };
  } catch (err) {
    return { cancelled: false, reason: err?.message || String(err) };
  }
}

export function createSessionOpsMethods(ops, resolveWaitJobScript) {
  return {
    runDoctor({ daemonInfo, version = PLUGIN_VERSION } = {}) {
      return runEnvironmentDoctor({ store: this.store, orchestrator: this, daemonInfo, version });
    },

    async sessionAction({
      action,
      cwd,
      role,
      slot = "default",
      sessionId,
      jobId,
      jobIds,
      conversationId,
      modelId,
      kind,
      message,
      clientId,
      mcpSessionId,
      steerSource,
      steerClientName,
    }, doctorOptions) {
      // Steer attribution: MCP callers tag themselves plus their upstream client name; the UI
      // route always tags "ui". Anything else is recorded without a source.
      const steerAttribution = {
        steerSource: steerSource === "mcp" || steerSource === "ui" ? steerSource : "",
        steerClientName: typeof steerClientName === "string" ? steerClientName.trim().slice(0, 80) : "",
      };
      if (action === "doctor") {
        const report = await this.runDoctor(doctorOptions);
        return { ...report, text: formatDoctorReport(report) };
      }
      if (action === "status") {
        // Standalone integrations may still supply their own quota refresher.
        if (!this.quotaScheduler) void refreshQueueQuotas(this).catch(() => {});
        const codexRateLimits = this.engines.codex.latestRateLimits;
        const receipts = this.store.listReceipts();
        const queueSummary = ops(this).buildQueueSummary();
        return {
          enabled: this.store.settings.enabled,
          ...queueSummary,
          limits: {
            maxConcurrency: this.store.settings.maxConcurrency,
            defaultEntryConcurrency: this.store.settings.defaultEntryConcurrency ?? 2,
            freeSlots: queueSummary.freeSlots,
            queuedCount: queueSummary.queuedCount,
            queueLimit: queueSummary.queueLimit,
            recommendedMaxConcurrency: recommendMaxConcurrency().recommended,
            silentCheckinMin: this.store.settings.silentCheckinMin,
            longRunCheckinMin: this.store.settings.longRunCheckinMin,
            retentionDays: this.store.settings.retentionDays,
            allowHephaestusFullAccess: Boolean(this.store.settings.allowHephaestusFullAccess),
            allowWorktreeParallelWrite: this.store.settings.allowWorktreeParallelWrite === true,
            memoryProtectionEnabled: this.store.settings.memoryProtectionEnabled === true,
            asyncBackgroundMode: this.store.settings.asyncBackgroundMode === true,
            inspectorEnabled: this.store.settings.inspectorEnabled === true,
            inspectorModelId: this.store.settings.inspectorModelId || null,
            waitJobScript: resolveWaitJobScript(),
          },
          interruptedJobs: ops(this).interruptedJobs(),
          processPool: processBudget.getStats(),
          roles: {
            oracle: ops(this).roleStatus("oracle"),
            hephaestus: ops(this).roleStatus("hephaestus"),
          },
          codexRateLimits,
          activeJobs: ops(this).activeQueueJobs().map((j) => ({
            jobId: j.jobId,
            role: j.role,
            slot: j.slot,
            status: j.status,
            queuedAt: j.queuedAt ?? null,
            queuePosition: j.status === "queued" ? (j.queuePosition || null) : null,
            title: j.title || "",
            sessionId: j.sessionId || "",
            conversationId: j.conversationId || "",
            ...(j.client?.clientId && { clientId: j.client.clientId }),
            ...(j.client?.mcpSessionId && { mcpSessionId: j.client.mcpSessionId }),
            engine: j.engine,
            modelId: j.modelId || "",
            elapsedSec: Number(((Date.now() - j.startedAt) / 1000).toFixed(1)),
            silentSec: Number(((Date.now() - j.lastActivityAt) / 1000).toFixed(1)),
            lastAction: j.lastAction || lastMeaningfulAction(j.activities, RECOVER_ACTION_TEXT_MAX),
            stallAlert: j.stallAlert || null,
            logPath: j.logPath,
            checkpointPath: ops(this).checkpointPath(j.jobId),
          })),
          sessions: this.store.listSessions(),
          receiptCount: receipts.length,
          receipts: receipts.slice(0, 50),
          telemetry: this.telemetry.getSummary(10),
        };
      }

      if (action === "recover") {
        return ops(this).recoverHandoff({ jobId, jobIds, cwd, role, conversationId, clientId });
      }

      if (action === "ack") {
        return ops(this).ackHandoff({ jobId, jobIds, kind, clientId });
      }

      if (action === "interrupt" && jobId) {
        const target = this.jobs.get(jobId);
        if (clientId && target?.client?.clientId && target.client.clientId !== clientId) {
          return { ok: false, text: `Job ${jobId} is not running.` };
        }
        return this.stopJob(jobId);
      }

      role ||= "oracle";
      // Check live jobs first so Turn 1 sessions can be steered before persisting.
      if (action === "steer" || action === "interrupt") {
        const directTarget = jobId ? this.jobs.get(jobId) : null;
        const directAllowed = !clientId || !directTarget?.client?.clientId || directTarget.client.clientId === clientId;
        const runningJob =
          (directTarget && directAllowed ? directTarget : null) ||
          ops(this).runningJobs().find((j) => {
            if (clientId && j.client?.clientId && j.client.clientId !== clientId) return false;
            if (sessionId) return j.sessionId === sessionId;
            if (mcpSessionId && j.client?.mcpSessionId && j.client.mcpSessionId !== mcpSessionId) return false;
            return (!cwd || normalizeWorkspaceKey(j.cwd) === normalizeWorkspaceKey(cwd)) &&
              j.role === role &&
              j.slot === ((slot || "default").trim() || "default");
          });
        if (runningJob && runningJob.status === "running") {
          if (action === "interrupt") {
            return this.stopJob(runningJob.jobId);
          }
          if (!message) return { ok: false, text: "message is required for steer." };
          const steerText = String(message);
          if (runningJob.engine === "codex" && runningJob.sessionId) {
            await this.engines.codex.steerTurn(runningJob.sessionId, steerText);
            ops(this).appendJobLog(runningJob, {
              type: "steer", summary: `[原生插话] ${steerText.slice(0, 120)}`, ...steerAttribution,
            });
            return {
              ok: true,
              steerMode: "native",
              jobId: runningJob.jobId,
              sessionId: runningJob.sessionId,
              ...steerAttribution,
              text: `Steered active turn on ${runningJob.sessionId} (${runningJob.jobId}).`,
            };
          }
          // Non-Codex engines have no native mid-turn steer: gracefully interrupt the live turn and
          // let runAskTurn resume the SAME sessionId with the correction applied.
          if ((runningJob.softSteerRounds || 0) >= MAX_SOFT_STEER_ROUNDS) {
            return { ok: false, steerMode: "limit", jobId: runningJob.jobId,
              text: `Soft steer limit reached (${MAX_SOFT_STEER_ROUNDS} corrections for this job).` };
          }
          if (runningJob.softSteer || runningJob.interruptRequested) {
            return { ok: false, steerMode: "busy", jobId: runningJob.jobId, text: "A turn interruption is already pending." };
          }
          const steerEngine = mountedEngine(runningJob) || ops(this).getEngine(runningJob.engine);
          const base = steerEngine?.baseEngine || steerEngine;
          if (!runningJob.sessionId || typeof steerEngine?.interruptTurn !== "function" ||
              base?.supportsResume === false || (base?.descriptor?.protocol && !executionCapabilities(base.descriptor).supportsResume)) {
            return {
              ok: false,
              steerMode: "unsupported",
              jobId: runningJob.jobId,
              text: `Mid-turn steer is unavailable on ${runningJob.engine}: it has no resumable persistent session (running job ${runningJob.jobId}).`,
            };
          }
          const sid = runningJob.sessionId;
          const model = this.store.getModelById(runningJob.modelId);
          const steer = { message: steerText, sessionId: sid };
          runningJob.softSteer = steer;
          steer.cancellation = Promise.resolve().then(() => cancelForSteer(steerEngine, sid, model)).then((result) => {
            if (result.cancelled) runningJob.softSteerRounds = (runningJob.softSteerRounds || 0) + 1;
            return result;
          });
          const cancellation = await steer.cancellation;
          if (!cancellation.cancelled) {
            if (runningJob.softSteer === steer) delete runningJob.softSteer;
            return {
              ok: false,
              steerMode: "unsupported",
              jobId: runningJob.jobId,
              text: `Soft steer failed on ${runningJob.engine}: ${cancellation.reason}`,
            };
          }
          ops(this).appendJobLog(runningJob, {
            type: "steer", summary: `[打断续跑] ${steerText.slice(0, 120)}`, ...steerAttribution,
          });
          return {
            ok: true,
            steerMode: "soft_steer",
            jobId: runningJob.jobId,
            sessionId: sid,
            ...steerAttribution,
            text: `Soft steer queued on ${runningJob.jobId} (${runningJob.engine}): the running turn is interrupted and resumes on session ${sid} with the correction applied.`,
          };
        }
      }

      const roleCfg = this.store.getRoleConfig(role);
      const rec = sessionId
        ? this.store.getSessionById(sessionId)
        : this.store.getSession(cwd || process.cwd(), role, slot, roleCfg.model?.id || "");

      if (!rec) {
        return { ok: false, text: `No active session found for role=${role}.` };
      }

      const engine = ops(this).getEngine(rec.engine);
      if (action === "reset") {
        if (rec.engine === "codex") await this.engines.codex.deleteSession(rec.sessionId);
        this.store.deleteSessionById(rec.sessionId);
        return { ok: true, text: `Reset session ${rec.sessionId} (${rec.role}).` };
      }

      if (action === "compact") {
        if (rec.engine === "codex") {
          await this.engines.codex.compactSession(rec.sessionId);
          return { ok: true, text: `Compaction started for Codex session ${rec.sessionId}.` };
        }
        return {
          ok: false,
          text: `Native compaction is supported on Codex; for ${rec.engine}, use reset when switching tasks.`,
        };
      }

      if (action === "fork") {
        if (rec.engine === "codex") {
          const res = await this.engines.codex.forkSession(rec.sessionId, rec.cwd, rec.role);
          if (res.sessionId) {
            this.store.setSessionById(res.sessionId, {
              ...rec,
              sessionId: res.sessionId,
              title: rec.title ? `${rec.title} (fork)` : "",
              createdAt: new Date().toISOString(),
            });
          }
          return { ok: true, sessionId: res.sessionId, text: `Forked to new Codex session ${res.sessionId}.` };
        }
        return { ok: false, text: `Session fork is currently supported on Codex.` };
      }

      if (action === "steer") {
        if (!message) return { ok: false, text: "message is required for steer." };
        if (rec.engine === "codex") {
          await this.engines.codex.steerTurn(rec.sessionId, message);
          return { ok: true, text: `Steered active turn on ${rec.sessionId}.` };
        }
        return {
          ok: false,
          text: `Mid-turn steer requires an actively running turn: non-Codex resumable engines support soft_steer while a turn is running (interrupts the active turn and resumes the same sessionId, up to ${MAX_SOFT_STEER_ROUNDS} rounds per job), and Codex supports native session steer. No active running job was found for session ${rec.sessionId}.`,
        };
      }

      if (action === "interrupt") {
        const model = this.store.getModelById(rec.modelId);
        await engine?.interruptTurn?.(rec.sessionId, model);
        return { ok: true, text: `Interrupt signal sent to ${rec.sessionId}.` };
      }

      return { ok: false, text: `Unknown action: ${action}` };
    },
  };
}
