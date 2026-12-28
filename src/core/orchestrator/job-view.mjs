import fs from "node:fs";
import path from "node:path";
import { RECOVER_ACTION_TEXT_MAX, lastMeaningfulAction } from "./job-activity.mjs";
import { safeReadCheckpoint } from "./job-persistence.mjs";
import { redactDiagnostic } from "../diagnostic-redact.mjs";

const STATUS_SUFFIX = ".status.json";
const RECONCILE_INTERVAL_MS = 15_000;
const IO_BATCH_SIZE = 32;
// Long-running daemons must not keep every historical snapshot body in RAM. Only the newest
// 500 bodies stay cached; older entries keep their lightweight index metadata and are re-read
// from disk on demand (asynchronously, in the normal IO batch).
export const MAX_CACHED_SNAPSHOTS = 500;
const diskIndexes = new WeakMap();

function diskIndex(owner) {
  if (!diskIndexes.has(owner)) {
    diskIndexes.set(owner, { entries: new Map(), sorted: null, scan: null, nextCheck: 0, snapshotOrder: new Map(), inFlight: new Set() });
  }
  return diskIndexes.get(owner);
}

/** Mark a full snapshot body as most-recently used. */
function rememberSnapshot(index, item) {
  index.snapshotOrder.delete(item.jobId);
  index.snapshotOrder.set(item.jobId, item);
}

/**
 * Evict the oldest cached snapshot BODIES once the bound is exceeded. The entry itself (path,
 * identity, mtime) survives, so the next read rehydrates only the rows that are actually shown.
 *
 * A body that is currently being projected (in-flight read) is never evicted: dropping it mid-read
 * would silently lose that row instead of rehydrating it.
 */
function trimSnapshotCache(index) {
  const order = index.snapshotOrder;
  if (order.size <= MAX_CACHED_SNAPSHOTS) return;
  const evictable = [...order.entries()].filter(([jobId]) => !index.inFlight.has(jobId));
  let excess = order.size - MAX_CACHED_SNAPSHOTS;
  for (const [jobId, item] of evictable) {
    if (excess <= 0) break;
    order.delete(jobId);
    if (index.entries.get(jobId) === item) delete item.snapshot;
    excess -= 1;
  }
}

function fileIdentity(stat) {
  return `${stat.mtimeMs}:${stat.size}:${stat.ino}:${stat.birthtimeMs}`;
}

async function mapInBatches(items, visit) {
  for (let i = 0; i < items.length; i += IO_BATCH_SIZE) {
    await Promise.all(items.slice(i, i + IO_BATCH_SIZE).map(visit));
  }
}

async function reconcileIndex(index, jobsDir, localChanges) {
  let files;
  try {
    files = await fs.promises.readdir(jobsDir);
  } catch (error) {
    if (error.code !== "ENOENT") return;
    files = [];
  }
  const next = new Map();
  await mapInBatches(files.filter((file) => file.endsWith(STATUS_SUFFIX) && file !== STATUS_SUFFIX), async (file) => {
    const jobId = file.slice(0, -STATUS_SUFFIX.length);
    const fullPath = path.join(jobsDir, file);
    const previous = index.entries.get(jobId);
    let stat;
    try { stat = await fs.promises.stat(fullPath); } catch (error) {
      if (error.code !== "ENOENT" && previous) next.set(jobId, previous);
      return;
    }
    if (!stat.isFile()) return;
    const identity = fileIdentity(stat);
    next.set(jobId, previous?.identity === identity ? previous : { jobId, fullPath, identity, mtimeMs: stat.mtimeMs });
  });
  // Preserve daemon writes and rollbacks that landed during the asynchronous scan.
  for (const jobId of localChanges) {
    const current = index.entries.get(jobId);
    if (current) next.set(jobId, current);
    else next.delete(jobId);
  }
  if (next.size !== index.entries.size || [...next].some(([id, item]) => index.entries.get(id) !== item)) {
    index.entries = next;
    for (const id of [...index.snapshotOrder.keys()]) if (!next.has(id)) index.snapshotOrder.delete(id);
    index.sorted = null;
  }
}

function loadSnapshot(item, index) {
  if (item.snapshot !== undefined) {
    if (index) rememberSnapshot(index, item);
    return item.snapshot;
  }
  item.loading ??= (async () => {
    let handle;
    try {
      handle = await fs.promises.open(item.fullPath, "r");
      if (fileIdentity(await handle.stat()) !== item.identity) return;
      const raw = await handle.readFile("utf8");
      if (fileIdentity(await handle.stat()) !== item.identity) return;
      try {
        const snapshot = JSON.parse(raw);
        item.snapshot = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) ? snapshot : null;
        if (index && item.snapshot) rememberSnapshot(index, item);
      } catch {
        item.snapshot = null;
      }
    } catch (error) {
      if (error.code === "ENOENT") item.snapshot = null;
    } finally {
      await handle?.close().catch(() => {});
      delete item.loading;
    }
  })();
  return item.loading;
}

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

      cacheJobSnapshot(jobId, fullPath, snapshot, stat) {
        const index = diskIndex(this);
        if (stat) {
          const item = { jobId, fullPath, snapshot, identity: fileIdentity(stat), mtimeMs: stat.mtimeMs };
          index.entries.set(jobId, item);
          if (snapshot) rememberSnapshot(index, item);
          else index.snapshotOrder.delete(jobId);
          trimSnapshotCache(index);
        } else {
          index.entries.delete(jobId);
          index.snapshotOrder.delete(jobId);
        }
        index.scan?.localChanges.add(jobId);
        index.sorted = null;
      },

      async readDiskRecentJobs(limit, seenIds, now) {
        const jobsDir = path.join(this.store.dataDir, "jobs");
        const days = Number(this.store.settings.retentionDays) || 0;
        const cutoff = days > 0 ? now - days * 86_400_000 : 0;
        const index = diskIndex(this);
        if (!index.scan && index.nextCheck <= now) {
          const localChanges = new Set();
          index.nextCheck = now + RECONCILE_INTERVAL_MS;
          index.scan = { localChanges, done: reconcileIndex(index, jobsDir, localChanges).finally(() => { index.scan = null; }) };
        }
        if (index.scan) await index.scan.done;
        index.sorted ??= [...index.entries.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
        const candidates = [];
        for (const item of index.sorted) {
          if (cutoff && item.mtimeMs < cutoff) break;
          if (seenIds.has(item.jobId)) continue;
          candidates.push(item);
          if (candidates.length >= Math.max(limit * 2, 40)) break;
        }
        const missing = candidates.filter((item) => item.snapshot === undefined);
        // Rows that are being projected must survive a concurrent eviction (see trimSnapshotCache).
        for (const item of candidates) index.inFlight.add(item.jobId);
        try {
          if (missing.length) await mapInBatches(missing, (item) => loadSnapshot(item, index));
          const out = [];
          let configuredModel;
          const readConfiguredModel = () => (configuredModel ??= ops(this).readCodexConfiguredModel());
          for (const item of candidates) {
            const snap = item.snapshot;
            if (!snap || index.entries.get(item.jobId) !== item || this.jobs.has(item.jobId)) continue;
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
              logPath: path.join(jobsDir, `${item.jobId}.log`),
              outputPath: ops(this).outputPath(item.jobId),
              ...(snap.conversationId && { conversationId: snap.conversationId }),
              ...(snap.client && { client: snap.client }),
              ...(snap.worktree && { worktree: snap.worktree }),
              error: snap.error || "",
              ...(snap.stopReason && { stopReason: snap.stopReason }),
            });
          }
          return out;
        } finally {
          for (const item of candidates) index.inFlight.delete(item.jobId);
          // Trim only after the current page has been materialized, so a wide read never evicts a
          // snapshot it is still projecting. Evicted bodies are re-read lazily on the next request.
          trimSnapshotCache(index);
        }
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
        let snapshot = null;
        try { snapshot = JSON.parse(fs.readFileSync(ops(this).statusPath(id), "utf8")); } catch {}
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
            logPath: path.join(this.store.dataDir, "jobs", `${id}.log`),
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
