import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { jobLogPath, safeReadCheckpoint } from "../store/job-files.mjs";
import { readSnapshotPage } from "../store/job-snapshots.mjs";
import { redactDiagnostic } from "../diagnostic-redact.mjs";

function originalProjectPath(job) {
  return job?.worktree?.repoRoot || job?.originCwd || job?.originalCwd || job?.cwd || "";
}

const SAFE_FAILURE_CLASSES = new Set(["hard_wall", "transient", "circuit"]);
const SAFE_ROTATION_KINDS = new Set(["quota", "auth", "billing", "circuit", "rate_limit", "transient"]);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_REASON_RE = /^[a-z0-9_]{3,64}$/;

/** Only explicitly safe rotation values project to the UI; anything else is dropped. */
function safeRotation(rotation) {
  if (!rotation || typeof rotation !== "object") return null;
  const out = {};
  if (typeof rotation.fromProfileId === "string" && SAFE_ID_RE.test(rotation.fromProfileId)) out.fromProfileId = rotation.fromProfileId;
  if (typeof rotation.toProfileId === "string" && SAFE_ID_RE.test(rotation.toProfileId)) out.toProfileId = rotation.toProfileId;
  if (typeof rotation.kind === "string" && SAFE_ROTATION_KINDS.has(rotation.kind)) out.kind = rotation.kind;
  if (typeof rotation.reason === "string" && SAFE_REASON_RE.test(rotation.reason)) out.reason = rotation.reason;
  return Object.keys(out).length ? out : null;
}

/**
 * #41 — one safe `diagnostic` for memory jobs and disk-history snapshots alike:
 * derived from an already-redacted diagnostic when present, otherwise from the
 * legacy raw `error` run through the same B0 `redactDiagnostic` exit. The compat
 * `error` field itself is preserved by callers; the observability UI consumes
 * only this projection and must never fall back to raw error text.
 */
function safeJobDiagnostic(job) {
  const raw = job?.diagnostic || job?.error || "";
  return raw ? redactDiagnostic(raw) : "";
}

function fallbackFields(job) {
  const fallbackChain = Array.isArray(job?.fallbackChain) ? job.fallbackChain : [];
  const previous = fallbackChain.at(-1);
  const rotation = safeRotation(job?.rotation);
  const diagnostic = safeJobDiagnostic(job);
  return {
    fallbackChain, previousEngine: previous?.fromEngine ?? null, previousModelName: previous?.fromModelName ?? null,
    ...(rotation && { rotation }),
    ...(job?.failureClass && SAFE_FAILURE_CLASSES.has(job.failureClass) && { failureClass: job.failureClass }),
    ...(diagnostic && { diagnostic }),
  };
}

/**
 * Recent-job window. The rail used to be hard-capped at 30 rows, which silently hid
 * the tail of a single project group (40+ history rows could never be shown). The
 * floor is now 120 and callers may widen it up to the hard ceiling.
 */
export const RECENT_JOBS_MIN_LIMIT = 120;
export const RECENT_JOBS_MAX_LIMIT = 500;

/**
 * Resolves the effective window for `recentJobs`.
 * Legacy callers passing 30 keep working but are lifted to the floor; an explicit
 * per-request override from the daemon's `?limit=` can widen the window up to
 * `RECENT_JOBS_MAX_LIMIT`.
 */
export function resolveRecentLimit(limit, override) {
  const clamp = (value) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const requested = clamp(limit) || RECENT_JOBS_MIN_LIMIT;
  const boosted = clamp(override) || requested;
  return Math.min(RECENT_JOBS_MAX_LIMIT, Math.max(RECENT_JOBS_MIN_LIMIT, boosted));
}

export function createJobViewMethods(ops) {
  return {
    private: {
      formatJobModelDisplay(j, readConfiguredModel = ops(this).readCodexConfiguredModel) {
        if (!j) return "";
        if (j.resolvedModel) {
          if (j.engine === "codex" && !String(j.resolvedModel).includes("Codex")) {
            return `${j.resolvedModel} (Codex CLI)`;
          }
          return String(j.resolvedModel);
        }
        if (j.engine === "codex" && (!j.modelDisplayName || j.modelDisplayName === "GPT (Codex)")) {
          const configured = readConfiguredModel();
          if (configured) return `${configured} (Codex CLI)`;
        }
        return j.modelDisplayName || j.engine || "";
      },

      resolveJobChannelName(j) {
        if (!j) return "";
        if (j.channelName) return String(j.channelName);
        const model = j.modelId ? this.store.getModelById(j.modelId) : null;
        return model?.channelName ? String(model.channelName) : "";
      },

      // Compact, UI-safe projection of a job (shared by activeJobs / recentJobs / job detail).
      summarizeJob(j, now = Date.now()) {
        const running = j.status === "running";
        const endTs = running ? now : j.finishedAt || now;
        const channelName = ops(this).resolveJobChannelName(j);
        return {
          jobId: j.jobId,
          role: j.role,
          slot: j.slot,
          title: j.title || "",
          cwd: j.cwd || "",
          originCwd: originalProjectPath(j),
          sessionId: j.sessionId || "",
          engine: j.engine,
          ...fallbackFields(j),
          modelId: j.modelId || "",
          modelDisplayName: ops(this).formatJobModelDisplay(j),
          ...(channelName && { channelName }),
          status: j.status,
          elapsedSec: Number(((endTs - j.startedAt) / 1000).toFixed(1)),
          // Silent time only keeps ticking for live jobs; finished jobs freeze at their last activity.
          silentSec: Number((((running ? now : endTs) - j.lastActivityAt) / 1000).toFixed(1)),
          startedAt: j.startedAt,
          finishedAt: j.finishedAt || null,
          hitRate: j.hitRate ?? null,
          contextPct: j.contextPct ?? null,
          activityCount: j.activities?.length || 0,
          // `detail` is omitted here on purpose so the /api/state payload stays lightweight.
          recentActivities: (j.activities || []).filter((a) => !["start", "log"].includes(a.kind || a.type))
            .slice(-4).map((a) => ops(this).timelineRow(a)),
          lastSummary: j.lastSummary || "",
          lastAction: j.lastAction || lastMeaningfulAction(j.activities, RECOVER_ACTION_TEXT_MAX),
          logPath: j.logPath,
          outputPath: j.outputPath || (running ? "" : ops(this).outputPath(j.jobId)),
          ...(j.conversationId && { conversationId: j.conversationId }),
          ...(j.client && { client: j.client }),
          ...(j.worktree && { worktree: j.worktree }),
          error: j.error || "",
          ...(j.stopReason && { stopReason: j.stopReason }),
        };
      },

      async readDiskRecentJobs(limit, seenIds, now) {
        const days = Number(this.store.settings.retentionDays) || 0;
        const cutoff = days > 0 ? now - days * 86_400_000 : 0;
        const candidates = await readSnapshotPage(this.store, limit, seenIds, now, cutoff);
        const out = [];
        let configuredModel;
        const readConfiguredModel = () => (configuredModel ??= ops(this).readCodexConfiguredModel());
        for (const item of candidates) {
          const snap = item.snapshot;
          if (this.jobs.has(item.jobId)) continue;
          const startedAt = Number(snap.startedAt) || item.mtimeMs;
          if (cutoff && startedAt < cutoff) continue;
          const channelName = ops(this).resolveJobChannelName(snap);
          out.push({
            jobId: snap.jobId || item.jobId,
            role: snap.role || "oracle",
            slot: snap.slot || "default",
            title: snap.title || "",
            cwd: snap.cwd || "",
            originCwd: originalProjectPath(snap),
            sessionId: snap.sessionId || "",
            engine: snap.engine || "",
            ...fallbackFields(snap),
            modelId: snap.modelId || "",
            modelDisplayName: ops(this).formatJobModelDisplay(snap, readConfiguredModel),
            ...(channelName && { channelName }),
            status: snap.status === "running" ? "interrupted" : snap.status || (snap.error ? "failed" : "completed"),
            elapsedSec: snap.elapsedSec ?? null,
            silentSec: null,
            startedAt,
            finishedAt: snap.finishedAt || null,
            hitRate: snap.hitRate ?? null,
            contextPct: snap.contextPct ?? null,
            activityCount: Number(snap.activityCount) || 0,
            recentActivities: [],
            lastSummary: snap.lastSummary || "",
            lastAction: snap.lastAction || "",
            logPath: jobLogPath(this.store, item.jobId),
            outputPath: ops(this).outputPath(item.jobId),
            ...(snap.conversationId && { conversationId: snap.conversationId }),
            ...(snap.client && { client: snap.client }),
            ...(snap.worktree && { worktree: snap.worktree }),
            error: snap.error || "",
            ...(snap.stopReason && { stopReason: snap.stopReason }),
          });
        }
        return out;
      },

      // Newest-first jobs covering running, completed and failed states (memory + persisted disk snapshots).
      async recentJobs(limit, override) {
        const now = Date.now();
        const cap = resolveRecentLimit(limit, override);
        const disk = await ops(this).readDiskRecentJobs(cap, new Set(this.jobs.keys()), now);
        const mem = Array.from(this.jobs.values()).map((j) => ops(this).summarizeJob(j, now));
        return [...mem, ...disk]
          .sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
          .slice(0, cap);
      },
    },
    public: {
      async listRecentJobs(limit = 120) {
        const now = Date.now();
        const disk = await ops(this).readDiskRecentJobs(limit, new Set(this.jobs.keys()), now);
        const mem = [...this.jobs.values()].map(job => ops(this).summarizeJob(job, now));
        return [...mem, ...disk].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, limit);
      },
      // Live and reopened jobs use the same activity shape. Older jobs can replay their text log.
      getJobDetail(jobId) {
        const id = String(jobId || "").trim();
        if (!/^[a-zA-Z0-9_-]{3,48}$/.test(id)) return { ok: false, error: "Invalid jobId" };

        const job = this.jobs.get(id);
        if (job) {
          return {
            ok: true,
            job: {
              ...ops(this).summarizeJob(job),
              activities: (job.activities || []).map((a) => ({ ...ops(this).timelineRow(a), detail: a.detail || "" })),
              prompt: job.promptPreview || "",
              finalText: job.finalText || job.result?.text || ops(this).readFinalText(id),
              recovered: Boolean(job.recovered),
              checkpointPath: ops(this).checkpointPath(id),
              resultAck: this.store.getReceipt(id, "result_ack"),
              userAccepted: Boolean(this.store.getReceipt(id, "user_accept")),
            },
          };
        }

        const events = ops(this).readJobEvents(id);
        const legacy = events ? null : ops(this).readLegacyLog(id);
        const snapshot = ops(this).readJobSnapshot(id);
        const finalText = ops(this).readFinalText(id);
        if (!events && !legacy && !snapshot && !finalText) return { ok: false, error: "Job log not found" };
        const activities = events?.activities || legacy?.activities || [];
        const error = snapshot?.error || activities.findLast((a) => a.type === "error")?.summary || "";
        const checkpoint = safeReadCheckpoint(ops(this).checkpointPath(id));
        return {
          ok: true,
          job: {
            jobId: id,
            role: snapshot?.role || legacy?.role || "",
            slot: snapshot?.slot || legacy?.slot || "default",
            title: snapshot?.title || "",
            cwd: snapshot?.cwd || "",
            originCwd: originalProjectPath(snapshot),
            ...(snapshot?.worktree && { worktree: snapshot.worktree }),
            ...(snapshot?.client && { client: snapshot.client }),
            sessionId: snapshot?.sessionId || "",
            conversationId: snapshot?.conversationId || checkpoint?.conversationId || "",
            engine: snapshot?.engine || "",
            ...fallbackFields(snapshot),
            modelId: snapshot?.modelId || checkpoint?.modelId || "",
            modelDisplayName: ops(this).formatJobModelDisplay(snapshot),
            ...(ops(this).resolveJobChannelName(snapshot) && { channelName: ops(this).resolveJobChannelName(snapshot) }),
            status: snapshot?.status || (error ? "failed" : "completed"),
            elapsedSec: snapshot?.elapsedSec ?? null,
            silentSec: null,
            startedAt: snapshot?.startedAt ?? null,
            finishedAt: snapshot?.finishedAt ?? null,
            hitRate: snapshot?.hitRate ?? null,
            contextPct: snapshot?.contextPct ?? null,
            activityCount: activities.length,
            recentActivities: activities.slice(-5).map((a) => ops(this).timelineRow(a)),
            logPath: jobLogPath(this.store, id),
            activities,
            prompt: events?.prompt || "",
            finalText,
            error,
            ...(snapshot?.stopReason && { stopReason: snapshot.stopReason }),
            lastAction: snapshot?.lastAction || lastMeaningfulAction(activities, RECOVER_ACTION_TEXT_MAX),
            checkpointPath: ops(this).checkpointPath(id),
            checkpoint: checkpoint || null,
            resultAck: this.store.getReceipt(id, "result_ack"),
            userAccepted: Boolean(this.store.getReceipt(id, "user_accept")),
          },
        };
      },
    },
  };
}
