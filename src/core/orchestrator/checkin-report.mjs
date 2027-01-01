import crypto from "node:crypto";
import { formatLongRunScreening, GATEKEEPER_REASON_MAX, sanitizeHandoffText, suspendedOutput } from "../gatekeeper.mjs";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { checkpointPath, readJobText, safeReadCheckpoint, writeJobJson } from "../store/job-files.mjs";

export function createCheckinReportMethods(ops, resolveWaitJobScript) {
  return {
    isZh() {
      return this.store.settings.lang !== "en";
    },

    // Compact bilingual-safe phrasing for check-in headlines. `lang` follows the user's existing setting.
    checkinLabels() {
      const zh = ops(this).isZh();
      return {
        stillRunning: zh ? "仍在运行（未打断）" : "still running (untouched)",
        elapsed: zh ? "已运行" : "elapsed",
        silent: zh ? "静默" : "silent",
        lastAction: zh ? "最近动作" : "last action",
        errors: zh ? "近期错误" : "recent errors",
        recent: zh ? "近期活动" : "recent activity",
        noActivity: zh ? "暂无命令或文本输出" : "(no commands or text streamed yet)",
        options: zh ? "主 Agent 可选动作" : "Lead Agent options",
        inspect: zh ? "不打断地查看完整日志" : "inspect the full log without interrupting",
        keepWaiting: zh ? "继续等待" : "keep waiting",
        steer: zh ? "改方向（Codex）" : "steer (Codex)",
        stop: zh ? "停止子 Agent" : "stop the subagent",
        session: zh ? "会话" : "session",
        log: zh ? "日志" : "log",
        rearm: zh ? "重新挂钟（下一段巡检）" : "re-arm the doorbell (next interval)",
        checkpoint: zh ? "检查点" : "checkpoint",
        gatekeeper: zh ? "守门员" : "gatekeeper",
      };
    },

    // Distinct, machine-readable event for long-run check-ins. `wait-job.mjs` exits 5 on this.
    longRunEvent(job, reason) {
      const elapsedSec = Number(((Date.now() - job.startedAt) / 1000).toFixed(1));
      const silentSec = Number(((Date.now() - job.lastActivityAt) / 1000).toFixed(1));
      const action = lastMeaningfulAction(job.activities, RECOVER_ACTION_TEXT_MAX);
      return {
        exitCode: 5,
        event: "long_run_checkin",
        kind: reason,
        jobId: job.jobId,
        role: job.role,
        slot: job.slot || "default",
        title: sanitizeHandoffText(job.title || "", 60),
        engine: job.engine || "",
        modelId: job.modelId || "",
        sessionId: job.sessionId || "",
        conversationId: job.conversationId || "",
        cwd: job.cwd || "",
        elapsedSec,
        silentSec,
        lastAction: action,
        lastSummary: sanitizeHandoffText(job.lastSummary || "", 160),
        logPath: job.logPath || "",
        outputPath: job.outputPath || ops(this).outputPath(job.jobId),
        checkpointPath: ops(this).checkpointPath(job.jobId),
        longRunCheckinMin: Number(this.store.settings.longRunCheckinMin) || 0,
        silentCheckinMin: Number(this.store.settings.silentCheckinMin) || 0,
        worktree: job.worktree || null,
        at: Date.now(),
      };
    },

    checkpointPath(jobId) {
      return checkpointPath(this.store, jobId);
    },

    // Durable, idempotent checkpoint so a restarted waiter / restarted host can re-arm the interval.
    writeCheckpoint(job, reason, extra = {}) {
      const event = ops(this).longRunEvent(job, reason);
      const prior = safeReadCheckpoint(ops(this).checkpointPath(job.jobId));
      const checkpoint = {
        version: 1,
        jobId: job.jobId,
        role: job.role,
        title: event.title,
        sessionId: event.sessionId,
        conversationId: event.conversationId,
        cwd: event.cwd,
        engine: event.engine,
        modelId: event.modelId,
        worktree: event.worktree,
        lastAction: event.lastAction,
        lastSummary: event.lastSummary,
        logPath: event.logPath,
        outputPath: event.outputPath,
        taskSummary: sanitizeHandoffText(job.taskSummary || job.promptPreview || "", 1200),
        longRunCheckinMin: event.longRunCheckinMin,
        silentCheckinMin: event.silentCheckinMin,
        rearmToken: `rearm_${crypto.randomBytes(8).toString("hex")}`,
        rearmCount: (Number(prior?.rearmCount) || 0) + 1,
        rearmAfterMs: Math.max(60_000, (Number(this.store.settings.longRunCheckinMin) || 10) * 60_000),
        reason,
        ...extra,
        updatedAt: Date.now(),
        firstAt: prior?.firstAt || Date.now(),
      };
      try {
        writeJobJson(ops(this).checkpointPath(job.jobId), checkpoint);
      } catch {}
      return checkpoint;
    },

    doorbellRearmCommand(jobId, extraArgs = "") {
      const longRunMin = Number(this.store.settings.longRunCheckinMin) || 0;
      const args = [
        `--data-dir "${this.store.dataDir}"`,
        `--stall-sec ${Math.max(60, (Number(this.store.settings.silentCheckinMin) || 3) * 60)}`,
        longRunMin > 0 ? `--long-run-min ${longRunMin}` : "",
        `--rearm`,
        extraArgs.trim(),
        jobId,
      ].filter(Boolean);
      return `node "${resolveWaitJobScript()}" ${args.join(" ")}`;
    },

    async buildCheckinReport(job, reason, detail = "summary", screening, options = {}) {
      const wm = typeof options === "string" ? options : options?.wakeMode;
      const isLongPoll = wm === "mcp_long_poll";
      const isQueued = job.status === "queued";
      const elapsedSec = ((Date.now() - job.startedAt) / 1000).toFixed(1);
      const silentSec = ((Date.now() - job.lastActivityAt) / 1000).toFixed(1);
      const labels = ops(this).checkinLabels();
      const isLongRun = reason === "long_run_checkin" && !isQueued;
      const action = lastMeaningfulAction(job.activities, RECOVER_ACTION_TEXT_MAX);
      const screeningFields = screening?.reason && !isQueued ? { gatekeeper: screening } : {};
      const screeningLine = isQueued ? "" : formatLongRunScreening(screening);
      const checkpoint = isLongRun ? ops(this).writeCheckpoint(job, reason, screeningFields) : null;
      const rearm = isLongPoll || isQueued ? null : isLongRun ? ops(this).doorbellRearmCommand(job.jobId) : ops(this).doorbellCommand(job.jobId);
      const sid = job.sessionId || "(none)";
      const title = sanitizeHandoffText(job.title || job.jobId, 60);
      const backgroundLine = job.suspended
        ? "[SUSPENDED_WAIT] Latest ACP output: " + (suspendedOutput(job) || "(awaiting output)")
        : "";
      const actionLine = action
        ? `${labels.lastAction}: [${action.kind}] ${sanitizeHandoffText(action.text, 140)}`
        : `${labels.lastAction}: (none)`;

      const fullLog = readJobText(job.logPath);

      if (detail === "full") {
        const tail =
          fullLog.length > 16_000
            ? fullLog.slice(-16_000)
            : fullLog || "(no activity logged yet)";
        return {
          status: reason,
          event: isLongRun ? "long_run_checkin" : reason,
          exitCode: isLongRun ? 5 : null,
          jobId: job.jobId,
          sessionId: job.sessionId || "",
          conversationId: job.conversationId || "",
          elapsedSec: Number(elapsedSec),
          silentSec: Number(silentSec),
          lastAction: action,
          logPath: job.logPath,
          checkpointPath: checkpoint ? ops(this).checkpointPath(job.jobId) : "",
          rearm,
          ...screeningFields,
          text: [
            isQueued
              ? `[Non-Interrupting Inspection · ${reason}] Job ${job.jobId} (${job.role}:${job.slot || "default"} · ${title}) is QUEUED (position ${job.queuePosition || 1}) — not started yet.`
              : `[Non-Interrupting Inspection · ${reason}] Job ${job.jobId} (${job.role}:${job.slot || "default"} · ${title}) is STILL RUNNING — ${labels.stillRunning}.`,
            `${labels.elapsed}: ${elapsedSec}s | ${labels.silent}: ${silentSec}s | ${labels.session}: ${sid}`,
            ...(screeningLine ? [screeningLine] : []),
            ...(backgroundLine ? [backgroundLine] : []),
            actionLine,
            `${labels.log}: ${job.logPath}`,
            `--- Full Recent Activity ---`,
            tail,
            `--- ${labels.options} ---`,
            `1) ${labels.keepWaiting}: agent_relay_poll(jobId="${job.jobId}")`,
            `2) ${labels.steer}: agent_relay_session(action="steer", sessionId="${sid}", message="...")`,
            `3) ${labels.stop}: agent_relay_session(action="interrupt", jobId="${job.jobId}")`,
            isLongPoll
              ? `4) ${labels.keepWaiting}: agent_relay_poll(jobIds=["${job.jobId}"])`
              : `4) ${labels.rearm}: ${rearm || ops(this).doorbellCommand(job.jobId)}`,
          ].join("\n"),
        };
      }

      // Error-prioritized structured extraction (always computed for gating & fallback)
      const errors = job.activities
        .filter((a) => a.type === "error" || /exit=[1-9]\b/.test(a.summary))
        .slice(-6);
      const recent = job.activities.slice(-8);
      const structuredBlock = [
        errors.length > 0
          ? `${labels.errors}:\n${errors.map((e) => `  ! ${sanitizeHandoffText(e.summary, 140)}`).join("\n")}`
          : null,
        recent.length > 0
          ? `${labels.recent} (${recent.length}):\n${recent.map((a) => `  - [${String(a.ts || "").slice(11, 19)}] ${sanitizeHandoffText(a.summary, 120)}`).join("\n")}`
          : `${labels.recent}: ${labels.noActivity}`,
      ]
        .filter(Boolean)
        .join("\n");

      const aiSummary = job.stallAlert?.verdict
        ? `${ops(this).isZh() ? "判定" : "verdict"}: ${job.stallAlert.verdict} · ${job.stallAlert.reason}`
        : "";
      const stallLine = job.stallAlert
        ? `${labels.stall}: ${sanitizeHandoffText(job.stallAlert.reason, GATEKEEPER_REASON_MAX)} (${sanitizeHandoffText(job.stallAlert.source || "silence_timeout", 24)})`
        : "";

      return {
        status: reason,
        event: isLongRun ? "long_run_checkin" : reason,
        exitCode: isLongRun ? 5 : null,
        jobId: job.jobId,
        sessionId: job.sessionId || "",
        conversationId: job.conversationId || "",
        elapsedSec: Number(elapsedSec),
        silentSec: Number(silentSec),
        lastAction: action,
        logPath: job.logPath,
        checkpointPath: checkpoint ? ops(this).checkpointPath(job.jobId) : "",
        rearm,
        ...screeningFields,
        text: [
          // "STILL RUNNING" is a stable machine-readable token shared with the e2e auto-poll loop.
          isQueued
            ? `[Non-Interrupting Check-in · ${reason}] Job ${job.jobId} (${job.role}:${job.slot || "default"} · ${title}) is QUEUED at position ${job.queuePosition || 1} (not started yet).`
            : isLongRun
              ? `[Non-Interrupting Check-in · long_run_checkin · exit 5] Job ${job.jobId} (${job.role}:${job.slot || "default"} · ${title}) is STILL RUNNING — ${labels.stillRunning}.`
              : `[Non-Interrupting Check-in · ${reason}] Job ${job.jobId} (${job.role}:${job.slot || "default"} · ${title}) is STILL RUNNING — ${labels.stillRunning}.`,
          `${labels.elapsed}: ${elapsedSec}s | ${labels.silent}: ${silentSec}s | ${labels.session}: ${sid}`,
          actionLine,
          screeningLine,
          backgroundLine,
          stallLine || null,
          aiSummary
            ? `--- Inspector AI Summary ---\n${aiSummary}${errors.length > 0 ? `\n\n${labels.errors}:\n${errors.slice(-3).map((e) => `  ! ${sanitizeHandoffText(e.summary, 140)}`).join("\n")}` : ""}`
            : structuredBlock,
          `--- ${labels.options} ---`,
          `• ${labels.inspect}: agent_relay_poll(jobId="${job.jobId}", waitSec=0, detail="full")`,
          `• ${labels.keepWaiting}: agent_relay_poll(jobId="${job.jobId}")`,
          `• ${labels.steer}: agent_relay_session(action="steer", sessionId="${sid}", message="...")`,
          `• ${labels.stop}: agent_relay_session(action="interrupt", jobId="${job.jobId}")`,
          isLongRun && !isLongPoll && !isQueued
            ? `• ${labels.rearm}: ${rearm}${checkpoint ? ` · ${labels.checkpoint}: ${ops(this).checkpointPath(job.jobId)}` : ""}`
            : `• ${labels.log}: ${job.logPath}`,
        ].filter(Boolean).join("\n"),
      };
    },

    doorbellCommand(jobId) {
      const stallSec = Math.max(60, (Number(this.store.settings.silentCheckinMin) || 3) * 60);
      const longRunMin = Number(this.store.settings.longRunCheckinMin) || 0;
      return [
        `node "${resolveWaitJobScript()}"`,
        `--data-dir "${this.store.dataDir}"`,
        `--stall-sec ${stallSec}`,
        longRunMin > 0 ? `--long-run-min ${longRunMin}` : "",
        jobId,
      ].filter(Boolean).join(" ");
    },
  };
}
