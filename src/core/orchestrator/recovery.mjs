import fs from "node:fs";
import path from "node:path";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { sanitizeHandoffText } from "../gatekeeper.mjs";
import { idempotencyIndexKey, sanitizeConversationId } from "./admission.mjs";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { CRASH_RECOVERY_ERROR, MANUAL_STOP_ERROR, isManualStop } from "./job-lifecycle.mjs";
import { writeAtomicJson } from "./job-persistence.mjs";

const RECOVER_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECOVER_SCAN_LIMIT = 500;

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createRecoveryMethods(ops) {
  return {
    private: {
      // Startup crash detection: any snapshot still "running" under another PID belongs to a host that died.
      recoverOrphanedJobs() {
        const jobsDir = path.join(this.store.dataDir, "jobs");
        let names = [];
        try {
          names = fs.readdirSync(jobsDir).filter((n) => n.endsWith(".status.json"));
        } catch {
          return;
        }
        const days = this.store.settings.retentionDays;
        const cutoff = days && days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
        for (const name of names) {
          const filePath = path.join(jobsDir, name);
          let snap;
          try {
            if (cutoff) {
              const st = fs.statSync(filePath);
              if (st.mtimeMs < cutoff) continue;
            }
            snap = JSON.parse(fs.readFileSync(filePath, "utf8"));
          } catch {
            continue;
          }
          if (!/^[a-zA-Z0-9_-]{3,48}$/.test(snap?.jobId || "") || name !== `${snap.jobId}.status.json`) continue;
          if (typeof snap.idempotencyKey === "string" && snap.idempotencyKey && typeof snap.idempotencyScope === "string") {
            this.idempotencyJobs.set(idempotencyIndexKey(snap), snap.jobId);
          }
          if (snap.status !== "running" || !snap.pid || isProcessAlive(snap.pid) || this.jobs.has(snap.jobId)) continue;
          const manual = isManualStop(snap);
          const finishedAt = Number(snap.updatedAt) || Date.now();
          const recovered = {
            ...snap,
            status: "interrupted",
            finishedAt,
            updatedAt: Date.now(),
            error: manual ? MANUAL_STOP_ERROR : CRASH_RECOVERY_ERROR,
            hostInterrupted: !manual,
            ...(manual && { stopReason: "manual_stop" }),
            elapsedSec: Number(((finishedAt - (Number(snap.startedAt) || finishedAt)) / 1000).toFixed(1)),
          };
          const diskTimeline = ops(this).readJobEvents(recovered.jobId);
          const job = {
            jobId: recovered.jobId,
            role: recovered.role || "oracle",
            slot: recovered.slot || "default",
            title: recovered.title || "",
            cwd: recovered.cwd || "",
            engine: recovered.engine || "",
            modelId: recovered.modelId || "",
            modelDisplayName: recovered.modelDisplayName || recovered.engine || "",
            fallbackChain: recovered.fallbackChain,
            outputChars: recovered.charCount ?? recovered.outputChars,
            outputVersion: recovered.outputVersion,
            sessionId: recovered.sessionId || "",
            conversationId: recovered.conversationId || "",
            status: "interrupted",
            startedAt: Number(recovered.startedAt) || finishedAt,
            lastActivityAt: Number(recovered.lastActivityAt) || finishedAt,
            lastCheckinAt: finishedAt,
            lastSummary: recovered.lastSummary || "",
            lastAction: recovered.lastAction || null,
            logPath: recovered.logPath || "",
            outputPath: recovered.outputPath || ops(this).outputPath(recovered.jobId),
            worktree: recovered.worktree,
            worktreeNotice: recovered.worktreeNotice,
            idempotencyKey: recovered.idempotencyKey,
            idempotencyScope: recovered.idempotencyScope,
            promptPreview: diskTimeline?.prompt || "",
            activities: diskTimeline?.activities || ops(this).readLegacyLog(recovered.jobId)?.activities || [],
            result: null,
            error: recovered.error,
            ...(recovered.stopReason && { stopReason: recovered.stopReason }),
            finishedAt,
            recovered: !manual,
            dismissed: false,
            waiters: [],
          };
          if (!job.taskSummary) job.taskSummary = job.promptPreview.slice(0, 1200);
          for (const activity of job.activities) {
            if (activity.status === "running") activity.status = "interrupted";
          }
          ops(this).saveJobEvents(job);
          try { writeAtomicJson(filePath, recovered); } catch {}
          this.jobs.set(job.jobId, job);
        }
      },

      interruptedJobs({ includeDismissed = false } = {}) {
        const now = Date.now();
        return Array.from(this.jobs.values())
          .filter((j) => j.recovered && j.status === "interrupted" && (includeDismissed || !j.dismissed))
          .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))
          .map((j) => ({
            ...ops(this).summarizeJob(j, now),
            modelId: j.modelId || "",
            conversationId: j.conversationId || "",
            sessionId: j.sessionId || "",
            cwd: j.cwd || "",
            error: j.error || CRASH_RECOVERY_ERROR,
            lastSummary: j.lastSummary || "",
            lastAction: j.lastAction || lastMeaningfulAction(j.activities, RECOVER_ACTION_TEXT_MAX),
            outputPath: j.outputPath || ops(this).outputPath(j.jobId),
            ack: this.store.getReceipt(j.jobId, "result_ack"),
            userAccepted: Boolean(this.store.getReceipt(j.jobId, "user_accept")),
          }));
      },

      readHandoffJob(jobId) {
        if (!/^[a-zA-Z0-9_-]{3,48}$/.test(String(jobId || ""))) return null;
        let snap;
        try { snap = JSON.parse(fs.readFileSync(ops(this).statusPath(jobId), "utf8")); } catch { return null; }
        if (!snap || snap.jobId !== jobId) return null;
        const cutoff = Date.now() - RECOVER_WINDOW_MS;
        // For an orphan, use the time it actually stopped rather than when startup rewrote it.
        const recentAt = Number(snap.finishedAt || snap.updatedAt);
        if (!recentAt || recentAt < cutoff) return null;
        if (snap.status === "interrupted" && isManualStop(snap)) return { ...snap, stopReason: "manual_stop", error: MANUAL_STOP_ERROR };
        return snap;
      },

      matchesHandoffCwd(snap, cwd) {
        const key = normalizeWorkspaceKey(cwd);
        return [snap.cwd, snap.originalCwd, snap.worktree?.repoRoot].some((value) =>
          value && normalizeWorkspaceKey(value) === key);
      },

      canResumeHandoff(snap) {
        return snap?.status === "interrupted" && snap.stopReason !== "manual_stop" &&
          Boolean((snap.hostInterrupted || snap.error === CRASH_RECOVERY_ERROR) && snap.sessionId && snap.modelId && snap.cwd && snap.engine && !snap.resumedBy);
      },

      // Recovery is only called on demand. Avoid reading out-of-window status files.
      scanRecentJobs({ cwd, conversationId }) {
        const dir = path.join(this.store.dataDir, "jobs");
        const cutoff = Date.now() - RECOVER_WINDOW_MS;
        let names;
        try { names = fs.readdirSync(dir); } catch { return []; }
        const recent = [];
        for (const name of names) {
          if (!name.endsWith(".status.json")) continue;
          try {
            const mtime = fs.statSync(path.join(dir, name)).mtimeMs;
            if (mtime >= cutoff) recent.push({ id: name.slice(0, -12), mtime });
          } catch {}
        }
        return recent.sort((a, b) => b.mtime - a.mtime).slice(0, RECOVER_SCAN_LIMIT)
          .map(({ id }) => ops(this).readHandoffJob(id))
          .filter((snap) => snap && snap.conversationId === conversationId && ops(this).matchesHandoffCwd(snap, cwd));
      },

      recoverPromptFor(snap) {
        const title = sanitizeHandoffText(snap.title || snap.jobId, 80);
        const cwd = snap.cwd || "(unknown cwd)";
        const heading = snap.stopReason === "manual_stop" ? "任务已手动停止" : `继续上次任务（${snap.status || "unknown"}）`;
        const action = snap.lastAction || lastMeaningfulAction(this.jobs.get(snap.jobId)?.activities, RECOVER_ACTION_TEXT_MAX);
        const task = sanitizeHandoffText(snap.taskSummary || snap.lastSummary || "", 600);
        const worktree = snap.worktree
          ? ` · worktree=${snap.worktree.worktreeRoot} · branch=${snap.worktree.branch}`
          : "";
        return [
          `${heading}: ${title} · job=${snap.jobId} · role=${snap.role || "?"}:${snap.slot || "default"}`,
          `原始 cwd=${cwd} · sessionId=${snap.sessionId || "(none)"} · engine=${snap.engine || "?"} · modelId=${snap.modelId || "(unknown)"}${worktree}`,
          action ? `上次有效动作: [${action.kind}] ${sanitizeHandoffText(action.text, RECOVER_ACTION_TEXT_MAX)}` : "上次有效动作: (none)",
          task ? `任务检查点: ${task}` : "任务检查点: (none persisted)",
          ops(this).canResumeHandoff(snap)
            ? `Continue through agent_relay_ask(resumeJobId="${snap.jobId}", role="${snap.role}", cwd=${JSON.stringify(cwd)}, prompt="Inspect the existing edits and continue the original task").`
            : snap.status === "completed" ? `Read the result via agent_relay_poll(jobId="${snap.jobId}") or its saved output, then acknowledge receipt.` : "No automatic restart checkpoint for this state.",
        ].join("\n");
      },

      resultAvailable(snap, ack) {
        if (snap.status !== "completed") return false;
        if (!ack) return true;
        const ackedAt = Date.parse(ack.createdAt || "") || 0;
        const ackHasVersion = ack.outputVersion !== undefined && ack.outputVersion !== null &&
          ack.outputVersion !== "" && Number.isFinite(Number(ack.outputVersion));
        if (ackHasVersion) {
          // Appended background output bumps outputVersion without changing finishedAt.
          if ((Number(snap.outputVersion) || 0) > Number(ack.outputVersion)) return true;
          const finishedAt = Number(snap.finishedAt) || Number(snap.updatedAt) || 0;
          // A newer completion (e.g. a resumed job) invalidates an older ACK for the same jobId.
          return finishedAt > ackedAt;
        }
        // Legacy receipts persisted before outputVersion existed: use timestamps only, so an
        // already-acknowledged version-1 result is not misread as unread.
        const finishedAt = Number(snap.finishedAt) || 0;
        const updatedAt = Number(snap.updatedAt) || 0;
        return Math.max(finishedAt, updatedAt) > ackedAt;
      },

      summarizeRecoverRow(snap) {
        const ack = this.store.getReceipt(snap.jobId, "result_ack");
        const accepted = this.store.getReceipt(snap.jobId, "user_accept");
        return {
          jobId: snap.jobId,
          role: snap.role || "",
          slot: snap.slot || "default",
          title: sanitizeHandoffText(snap.title || "", 60),
          status: snap.status || "unknown",
          engine: snap.engine || "",
          modelId: snap.modelId || "",
          sessionId: snap.sessionId || "",
          conversationId: snap.conversationId || "",
          cwd: snap.cwd || "",
          startedAt: snap.startedAt || null,
          finishedAt: snap.finishedAt || null,
          updatedAt: snap.updatedAt || null,
          elapsedSec: snap.elapsedSec ?? null,
          lastAction: snap.lastAction || null,
          lastSummary: sanitizeHandoffText(snap.lastSummary || "", 240),
          logPath: snap.logPath || "",
          outputPath: snap.outputPath || ops(this).outputPath(snap.jobId),
          checkpointPath: ops(this).checkpointPath(snap.jobId),
          worktree: snap.worktree || null,
          resultAck: ack || null,
          resultUnread: ops(this).resultAvailable(snap, ack),
          resumable: ops(this).canResumeHandoff(snap),
          ...(snap.stopReason && { stopReason: snap.stopReason, error: snap.error }),
          userAccepted: Boolean(accepted),
        };
      },

      recoverHandoff({ jobId, jobIds, cwd, role, conversationId }) {
        const explicitIds = [...new Set(
          [...(Array.isArray(jobIds) ? jobIds : []), ...(jobId ? [jobId] : [])]
            .map((id) => String(id || "").trim())
            .filter((id) => /^[a-zA-Z0-9_-]{3,48}$/.test(id))
        )];
        const scopedCwd = cwd ? path.resolve(cwd) : "";
        const wantedConv = sanitizeConversationId(conversationId);

        if (!explicitIds.length && (!scopedCwd || !wantedConv)) {
          return { ok: false, status: "scope_required", text: "Recovery needs exact job IDs, or the original cwd and conversationId." };
        }
        let matches = explicitIds.length
          ? explicitIds.map((id) => ops(this).readHandoffJob(id)).filter(Boolean)
          : ops(this).scanRecentJobs({ cwd: scopedCwd, conversationId: wantedConv }).filter((snap) =>
            ops(this).canResumeHandoff(snap) || ops(this).resultAvailable(snap, this.store.getReceipt(snap.jobId, "result_ack")) || snap.status === "running");
        matches = matches.filter((snap) => (!scopedCwd || ops(this).matchesHandoffCwd(snap, scopedCwd)) &&
          (!wantedConv || wantedConv === snap.conversationId) && (!role || snap.role === role));
        if (!matches.length) return { ok: false, status: "not_found", text: "No outstanding A.stand work matched this scope in the last 24 hours." };

        const rows = matches.map((s) => ops(this).summarizeRecoverRow(s));
        const lines = rows.map((r) => {
          const sid = r.sessionId ? ` · sessionId=${r.sessionId}` : "";
          const unread = r.resultUnread ? " · RESULT_UNREAD" : " · result_ack_recorded";
          const accepted = r.userAccepted ? " · user_accepted" : "";
          const wt = r.worktree ? ` · worktree=${r.worktree.worktreeRoot} (${r.worktree.branch})` : "";
          const snap = matches.find((s) => s.jobId === r.jobId);
          return `=== ${r.jobId} (${r.role}:${r.slot} · ${r.status}) ===\n${ops(this).recoverPromptFor(snap)}${sid}${wt}${r.status === "completed" ? unread : ""}${accepted}`;
        });
        return {
          ok: true,
          status: "recovered",
          jobIds: rows.map((r) => r.jobId),
          recovered: rows,
          unreadCount: rows.filter((r) => r.resultUnread).length,
          text: [
            `[Durable handoff · recovered ${rows.length} job(s) from disk, nothing restarted]`,
            ...lines,
            `ACK when the Lead has actually read a result: agent_relay_session(action="ack", jobId="<id>", kind="result_ack") — this records a durable receipt, it is NOT user acceptance.`,
            `Record real user acceptance separately with kind="user_accept".`,
          ].join("\n\n"),
        };
      },

      ackHandoff({ jobId, jobIds, kind = "result_ack" }) {
        const receiptKind = kind === "user_accept" ? "user_accept" : "result_ack";
        const ids = [...new Set(
          [...(Array.isArray(jobIds) ? jobIds : []), ...(jobId ? [jobId] : [])]
            .map((id) => String(id || "").trim())
            .filter(Boolean)
        )];
        if (ids.length === 0) {
          return { ok: false, text: "ack requires an explicit jobId or jobIds." };
        }
        const known = new Map(ids.map((id) => [id, ops(this).readHandoffJob(id)]).filter(([, snap]) =>
          snap?.status === "completed" && fs.existsSync(ops(this).outputPath(snap.jobId))));
        const unknown = ids.filter((id) => !known.has(id));
        if (unknown.length) {
          return { ok: false, text: `Cannot ACK unknown job(s): ${unknown.join(", ")}. ACK only jobs you actually recovered.` };
        }
        const receipts = ids.map((id) => {
          const snap = known.get(id);
          const receipt = this.store.putReceipt(id, receiptKind, {
            role: snap.role || "",
            sessionId: snap.sessionId || "",
            conversationId: snap.conversationId || "",
            cwd: snap.cwd || "",
            status: snap.status || "",
            finishedAt: snap.finishedAt || null,
            outputPath: snap.outputPath || ops(this).outputPath(id),
            ...(receiptKind === "result_ack" ? { outputVersion: Number(snap.outputVersion) || 0 } : {}),
            readAt: new Date().toISOString(),
          });
          return receipt;
        });
        return {
          ok: true,
          kind: receiptKind,
          jobIds: ids,
          duplicate: receipts.every((r) => r.duplicate),
          receipts,
          text: [
            `[Durable receipt · ${receiptKind}] ${ids.join(", ")}`,
            receiptKind === "user_accept"
              ? "Recorded USER ACCEPTANCE (the user approved the result)."
              : "Recorded RESULT ACK (the Lead read the result). This is NOT user acceptance.",
            receipts.some((r) => r.duplicate) ? "Duplicate ACK(s) were idempotent — the first receipt is preserved." : "",
          ].filter(Boolean).join("\n"),
        };
      },
    },
    public: {
      // User acknowledged the crash warning banner; the job stays in history as interrupted.
      dismissInterrupted(jobId) {
        const job = jobId ? this.jobs.get(jobId) : null;
        if (job && job.status === "interrupted") {
          job.dismissed = true;
          return { ok: true, text: `Dismissed interrupted job ${job.jobId}.` };
        }
        let count = 0;
        for (const j of this.jobs.values()) {
          if (j.status === "interrupted" && !j.dismissed) {
            j.dismissed = true;
            count++;
          }
        }
        return { ok: count > 0, text: count > 0 ? `Dismissed ${count} interrupted job(s).` : "No interrupted jobs." };
      },
    },
  };
}
