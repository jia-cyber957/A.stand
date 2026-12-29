import {
  formatLongRunScreening,
  GATEKEEPER_REASON_MAX,
  latestUpstreamStatus,
  sanitizeHandoffText,
  rearmLongRunCheckin,
  screenLongRunCheckin,
  suspendedOutput,
  takeLongRunCheckin,
  triageStallWithGatekeeper,
} from "../gatekeeper.mjs";
import { lastMeaningfulAction } from "./job-activity.mjs";
import { safeReadCheckpoint } from "../store/job-files.mjs";

const GATEKEEPER_MAX_DEFERRALS = 3;
export const GATEKEEPER_VERDICT_GRACE_MS = 30_000;
const TRIAGE_DETAIL_MAX = 600;

export function decideSilence({
  status = "running",
  hasAlert = false,
  silentMs = 0,
  triggerMs = 0,
  gatekeeperArmed = false,
  verdictPending = false,
} = {}) {
  if (status !== "running" || hasAlert) return { action: "none" };
  if (silentMs < triggerMs) return { action: "none" };
  if (!gatekeeperArmed) return { action: "alert", silentMs };
  if (verdictPending) return { action: "pending" };
  return { action: "judge", silentMs };
}

// Real progress resets the deferral budget and invalidates any in-flight verdict.
export function noteRealProgress(job) {
  if (!job || typeof job !== "object") return job;
  job.gatekeeperDeferrals = 0;
  job.gatekeeperLastVerdictAt = 0;
  return job;
}

// Existing `triage*` step type: `kind` is set explicitly so `#appendJobLog` never re-parses and
// drops `detail`. `detail` = what the job is doing (judge content), `summary` = one-line verdict.
export function buildTriageActivity({ summary, detail, type = "triage" } = {}) {
  return {
    type: type === "triage_alert" ? "triage_alert" : "triage",
    kind: type === "triage_alert" ? "triage_alert" : "triage",
    summary: sanitizeHandoffText(summary, 240),
    detail: sanitizeHandoffText(detail, TRIAGE_DETAIL_MAX),
    status: "done",
  };
}

export function createGatekeeperBridgeMethods(ops) {
  return {
    triageStallWithGatekeeper(model, job, elapsedSec, silentSec) {
      return triageStallWithGatekeeper(model, {
        zh: ops(this).isZh(), role: job.role, engine: job.engine, elapsedSec, silentSec,
        recentLines: (job.activities || []).slice(-30)
          .map((a) => `[${String(a.ts || "").slice(11, 19)}] [${a.type}] ${sanitizeHandoffText([a.summary, a.meta].filter(Boolean).join(" "), 200)}`).join("\n"),
        taskGoal: sanitizeHandoffText(job.taskSummary || job.title || "(unspecified)", 1200),
        action: lastMeaningfulAction(job.activities, 200),
        waitingOutput: suspendedOutput(job),
        upstreamStatus: latestUpstreamStatus(job),
      });
    },

    screenLongRun(job) {
      const intervalMs = this.store.settings.longRunCheckinMin * 60_000;
      const now = Date.now();
      if (!(intervalMs > 0 && now - (job.lastLongRunAt || job.startedAt) >= intervalMs)) return null;
      // The doorbell acknowledges an alert (or starts a fresh interval) through the checkpoint.
      const rearmAt = Number(safeReadCheckpoint(ops(this).checkpointPath(job.jobId))?.rearmAt);
      if (rearmAt <= now && rearmLongRunCheckin(job, rearmAt)) ops(this).writeStatusSnapshot(job, { force: true });
      return screenLongRunCheckin(job, {
        intervalMs, now,
        armed: ops(this).isGatekeeperArmed(), getModel: () => ops(this).gatekeeperModel(), zh: ops(this).isZh(),
        record: (screening) => {
          if (screening.verdict === "COMPLETE") {
            ops(this).finishSuspendedJob(job, "completed");
            return;
          }
          job.longRunScreening = screening;
          if (screening.verdict !== "CONTINUE") {
            job.longRunAlert = {
              at: Date.now(),
              verdict: screening.verdict,
              reason: sanitizeHandoffText(screening.reason, GATEKEEPER_REASON_MAX),
              deferrals: screening.deferrals,
            };
          }
          ops(this).appendJobLog(job, buildTriageActivity({ summary: formatLongRunScreening(screening), detail: screening.reason }));
          ops(this).writeStatusSnapshot(job, { force: true });
        },
      });
    },

    takeLongRun(job) {
      return takeLongRunCheckin(job, this.store.settings.longRunCheckinMin * 60_000);
    },

    // ---- Silent gatekeeper (opt-in). OFF: silence is surfaced as a plain stall alert. ON: judge first. ----
    isGatekeeperArmed() {
      return this.store.settings.inspectorEnabled === true && Boolean(this.store.settings.inspectorModelId);
    },

    gatekeeperModel() {
      const inspModel = this.store.getModelById(this.store.settings.inspectorModelId);
      if (!(inspModel?.mode === "api" && inspModel.apiKey && inspModel.baseUrl && inspModel.modelName)) return null;
      return inspModel;
    },

    // Called from the activity stream: real progress resets the deferral budget and clears a stale verdict.
    noteRealProgress(job) {
      noteRealProgress(job);
    },

    stallAlert(job, reason, { verdict = "", deferrals = 0 } = {}) {
      const clean = sanitizeHandoffText(reason, GATEKEEPER_REASON_MAX) || "stall detected";
      job.stallAlert = {
        at: Date.now(),
        reason: clean,
        source: verdict ? "gatekeeper" : "silence_timeout",
        verdict: verdict || "",
        deferrals,
        event: "stall_alert",
        exitCode: 2,
      };
      return job.stallAlert;
    },

    // Silences are evaluated on a timer; OFF => alert lead directly, ON => judge first (bounded deferrals).
    evaluateSilence(job) {
      const silentMin = Math.max(1, Number(this.store.settings.silentCheckinMin) || 3);
      const decision = decideSilence({
        status: job.status,
        hasAlert: Boolean(job.stallAlert),
        silentMs: Date.now() - (job.lastActivityAt || job.startedAt),
        triggerMs: silentMin * 60_000,
        gatekeeperArmed: ops(this).isGatekeeperArmed(),
        verdictPending: Boolean(job.gatekeeperVerdictPending),
      });
      if (decision.action === "alert") {
        // Gatekeeper OFF: do not judge, just alert the lead at the silence threshold.
        ops(this).stallAlert(job, `silent for ${Math.round(decision.silentMs / 1000)}s (silentCheckinMin=${silentMin})`);
        return { alerted: true, judged: false };
      }
      if (decision.action === "judge") return { needsJudge: true, silentMs: decision.silentMs };
      if (decision.action === "pending") return { pending: true };
      return null;
    },

    async judgeSilence(job, silentMs) {
      if (job.status !== "running" || job.stallAlert) return;
      if (job.gatekeeperVerdictPending) return; // never issue a second concurrent judging call
      const inspModel = ops(this).gatekeeperModel();
      const judgedAt = Date.now();
      const activityAtStart = job.lastActivityAt;
      const suspension = job.suspended;
      const output = job.acpLateOutput;
      job.gatekeeperVerdictPending = true;
      let res;
      try {
        const elapsedSec = ((judgedAt - job.startedAt) / 1000).toFixed(1);
        const silentSec = (silentMs / 1000).toFixed(1);
        res = await ops(this).triageStallWithGatekeeper(inspModel, job, elapsedSec, silentSec);
      } finally {
        job.gatekeeperVerdictPending = false;
      }
      job.gatekeeperLastVerdictAt = Date.now();
      if (job.status !== "running" || job.stallAlert) return;
      // Race guard: if real activity landed while the judge was thinking, its verdict is stale — ignore it.
      if (job.lastActivityAt !== activityAtStart || job.suspended !== suspension || job.acpLateOutput !== output) {
        job.gatekeeperDeferrals = 0;
        return;
      }

      if (res.verdict === "COMPLETE" && job.suspended) {
        ops(this).finishSuspendedJob(job, "completed");
        return;
      }

      const deferrals = Number(job.gatekeeperDeferrals) || 0;
      if (res.verdict === "CONTINUE" && deferrals < GATEKEEPER_MAX_DEFERRALS) {
        job.gatekeeperDeferrals = deferrals + 1;
        // Extend the judge window only; NEVER fake progress (lastActivityAt stays untouched).
        job.gatekeeperNextJudgeAt = Date.now() + Math.max(
          GATEKEEPER_VERDICT_GRACE_MS,
          (Number(this.store.settings.silentCheckinMin) || 3) * 60_000
        );
        const zh = ops(this).isZh();
        const line = zh
          ? `守门员判定继续等 (${job.gatekeeperDeferrals}/${GATEKEEPER_MAX_DEFERRALS}): ${res.reason}`
          : `Gatekeeper deferred (${job.gatekeeperDeferrals}/${GATEKEEPER_MAX_DEFERRALS}): ${res.reason}`;
        ops(this).appendJobLog(job, buildTriageActivity({ summary: line, detail: res.summary || res.reason }));
        ops(this).writeStatusSnapshot(job, { force: true });
        return;
      }

      const reason =
        res.verdict === "CONTINUE"
          ? ops(this).isZh()
            ? `连续延长 ${GATEKEEPER_MAX_DEFERRALS} 次仍无新活动，转交主 Agent (${res.reason})`
            : `Deferred ${GATEKEEPER_MAX_DEFERRALS} times with no new activity; handing off to the Lead (${res.reason})`
          : res.reason;
      const alert = ops(this).stallAlert(job, reason, { verdict: res.verdict, deferrals });
      ops(this).appendJobLog(job, {
        type: "triage_alert", kind: "triage_alert", status: "done",
        summary: ops(this).isZh() ? `守门员拉响警报: ${alert.reason}` : `Gatekeeper alert: ${alert.reason}`,
        detail: res.summary || alert.reason,
      });
      ops(this).writeStatusSnapshot(job, { force: true });
    },

    startStallGatekeeper(job) {
      // Allow a doorbell waiting at the deadline to see the verdict within its grace window.
      const longRunTimer = setInterval(() => {
        if (job.status !== "running") return;
        const armed = ops(this).isGatekeeperArmed();
        if (job.statusGatekeeperArmed !== armed) ops(this).writeStatusSnapshot(job, { force: true });
        if (armed) void ops(this).screenLongRun(job);
      }, 3_000);
      longRunTimer.unref?.();

      let inFlight = false;
      const timer = setInterval(async () => {
        if (job.status !== "running" || inFlight || job.stallAlert) return;
        if (job.gatekeeperVerdictPending) return;
        const now = Date.now();
        if (job.gatekeeperNextJudgeAt && now < job.gatekeeperNextJudgeAt) return;
        const decision = ops(this).evaluateSilence(job);
        if (!decision?.needsJudge) {
          if (decision?.alerted) ops(this).writeStatusSnapshot(job, { force: true });
          return;
        }
        inFlight = true;
        try {
          await ops(this).judgeSilence(job, decision.silentMs);
        } finally {
          inFlight = false;
        }
      }, 15_000);
      timer.unref?.();
      job.stopGatekeeper = () => {
        clearInterval(timer);
        clearInterval(longRunTimer);
        delete job.stopGatekeeper;
      };
    },
  };
}
