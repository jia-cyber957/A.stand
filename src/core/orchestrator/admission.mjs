import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { initialLongRunGoal } from "../gatekeeper.mjs";
import { normalizeWorkspaceKey } from "../paths.mjs";
import { billParts, billSlot, splitSlot } from "../queue-key.mjs";
import { detectGitRepo } from "../worktree.mjs";
import { jobLogPath } from "../store/job-files.mjs";
import { clampInt } from "../store/fs-utils.mjs";

export const MAX_BLOCKING_WAIT_MS = 120_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 160;
const DUPLICATE_PROTECTED_PREFIX = "[DUPLICATE_DISPATCH_PROTECTED]";

// Carries requestHash/promotingJob into nested calls (e.g. review delegating to ask).
export const admissionContext = new AsyncLocalStorage();

export function sanitizeConversationId(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const clean = raw.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 128);
  return clean.length >= 2 ? clean : "";
}

/** Canonical entry key: same account+model share ONE bucket across `slot:` rows and `queueAccounts` pins. */
export function canonicalEntryConcurrencyKey(model) {
  const slot = splitSlot(model?.queueKey || "");
  const rawBilling = String(model?.selectedBillingId || slot.billing || model?.accountProfileId || "").trim();
  const parts = billParts(rawBilling);
  const billing = billSlot(parts.profile || "default", parts.region || "");
  return "entry:" + JSON.stringify([model?.channelId || "", billing, model?.id || ""]);
}

export function cliConcurrencyBucket(model) {
  const key = canonicalEntryConcurrencyKey(model);
  return {
    key,
    label: model?.name || model?.modelName || model?.queueKey || model?.id || model?.channelName || model?.engine || "unknown",
    engine: model?.engine || "",
    channelId: model?.channelId || "",
    modelId: model?.id || "",
    queueKey: model?.queueKey || "",
  };
}

export function resolveCliConcurrencyLimit(store, model) {
  const bucket = cliConcurrencyBucket(model);
  const overrides = store?.settings?.cliConcurrencyLimits;
  if (overrides && typeof overrides === "object") {
    for (const candidate of [bucket.key, bucket.queueKey].filter(Boolean)) {
      const value = overrides[candidate];
      if (Number.isSafeInteger(value) && value > 0) {
        return Math.max(1, Math.min(16, value));
      }
    }
  }
  return clampInt(store?.settings?.defaultEntryConcurrency, 1, 16, 2);
}

export function computeRequestHash(args = {}) {
  const mode = args.mode === "review" ? "review" : "ask";
  const reviewTarget = mode === "review"
    ? [args.targetType || "uncommittedChanges", args.branch || "", args.sha || ""]
    : "";
  const promptText = mode === "review" ? (args.instructions ?? args.prompt ?? "") : (args.prompt ?? "");
  const tuple = [
    mode,
    reviewTarget,
    args.role || "oracle",
    String(args.slot || "default").trim() || "default",
    normalizeWorkspaceKey(args.cwd || process.cwd()),
    typeof args.sessionId === "string" ? args.sessionId.trim() : "",
    args.sandbox || "workspace-write",
    Boolean(args.worktree),
    String(promptText || "").trim().replace(/\s+/g, " "),
  ];
  return crypto.createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

// Upstream MCP client attribution (with per-window mcpSessionId to isolate shared clientIds).
export function sanitizeClientContext(clientContext) {
  if (!clientContext || typeof clientContext !== "object") return null;
  const clientId = typeof clientContext.clientId === "string" ? clientContext.clientId.trim().slice(0, 64) : "";
  if (!clientId) return null;
  const rawMcpSid = typeof clientContext.mcpSessionId === "string" ? clientContext.mcpSessionId.trim() : "";
  const mcpSessionId = rawMcpSid ? rawMcpSid.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 80) : "";
  return {
    clientId,
    clientLabel: typeof clientContext.clientLabel === "string" ? clientContext.clientLabel.trim().slice(0, 80) : "",
    iconKey: typeof clientContext.iconKey === "string" ? clientContext.iconKey.trim().slice(0, 40) : "generic",
    ...(mcpSessionId && { mcpSessionId }),
  };
}

export function idempotencyIndexKey({ idempotencyKey, idempotencyScope }) {
  // Encode the tuple so delimiters inside either field cannot alias another caller's key.
  return JSON.stringify([idempotencyScope, idempotencyKey]);
}

export function releaseJobWriters(activeWriters, job) {
  for (const key of job.writerKeys || []) {
    if (activeWriters.get(key) === job.jobId) activeWriters.delete(key);
  }
}

function entryRequestHash(entry) {
  return entry && typeof entry !== "string" ? entry.requestHash : undefined;
}

function entryJobId(entry) {
  if (typeof entry === "string") return entry;
  return entry?.jobId;
}

function isActiveStatus(status) {
  return status === "running" || status === "queued";
}

export function createAdmissionMethods(ops) {
  return {
    jobWorkspace(workDir, { isWriter = true, resumeWorktree } = {}) {
      const gitRepo = resumeWorktree
        ? { isGit: true, repoRoot: resumeWorktree.repoRoot, relSubdir: resumeWorktree.relSubdir || "" }
        : isWriter && this.store.settings.allowWorktreeParallelWrite === true ? detectGitRepo(workDir) : null;
      const keys = isWriter ? [normalizeWorkspaceKey(workDir)] : [];
      if (gitRepo?.isGit) keys.push(normalizeWorkspaceKey(gitRepo.repoRoot));
      const writerKeys = [...new Set(keys)];
      return {
        gitRepo, writerKeys,
        // Re-read ownership after each asynchronous strategy/admission check.
        busyWriter: () => {
          for (const key of writerKeys) {
            const owner = this.activeWriters.get(key);
            if (owner) return owner;
          }
        },
      };
    },

    registerJob({
      jobId, role, slot, title, prompt, summary = prompt, cwd, conversationId, clientAttribution, idempotency,
      selectionMode, requestedEffort, model, accountProfileId = model.selectedBillingId, sessionId = "",
      writerKeys, bucketReservation, release, logHeader, checkpoint, wt, details, promotingJob = null,
    }) {
      const now = Date.now();
      const existingQueued = promotingJob || admissionContext.getStore()?.promotingJob || null;
      // Global concurrency gate shared by ask & review: a fresh caller already holds one
      // pendingAdmissions slot (so rawFree >= 0 fits); promotion holds none (needs rawFree > 0).
      const rawFree = (this.store.settings.maxConcurrency || 1) - ops(this).runningJobs().length - this.pendingAdmissions.size;
      if (existingQueued ? rawFree <= 0 : rawFree < 0) {
        release.dropPending?.();
        throw Object.assign(new Error(
          `[CONCURRENCY_LIMIT] Global concurrency cap reached (${ops(this).runningJobs().length}/${this.store.settings.maxConcurrency} running). Queued instead of rejecting.`
        ), {
          code: "GLOBAL_CAPACITY_FULL", status: "concurrency_limit",
          concurrencyBucket: bucketReservation.bucket.key, modelId: model.id, engine: model.engine, channelId: model.channelId || "",
        });
      }
      if (existingQueued) {
        // Synchronous promotion transition: keep live waiters/activities and real jobId, acquire locks now.
        const fields = {
          role, slot, title, cwd,
          promptPreview: String(prompt || "").trim().slice(0, 4000),
          taskSummary: String(summary || "").replace(/\s+/g, " ").trim().slice(0, 1200),
          ...(conversationId && { conversationId }),
          ...(clientAttribution && { client: clientAttribution }),
          ...(idempotency || {}),
          selectionMode, requestedEffort,
          engine: model.engine, modelId: model.id,
          modelDisplayName: ops(this).displayModelName(model),
          channelName: model.channelName || "",
          concurrencyBucket: bucketReservation.bucket.key,
          ...(model.channelId && { channelId: model.channelId }),
          ...(model.queueKey && { queueKey: model.queueKey }),
          ...(accountProfileId && { accountProfileId }),
          sessionId: sessionId || existingQueued.sessionId || "",
          status: "running",
          startedAt: now, lastActivityAt: now, lastCheckinAt: now, lastLongRunAt: now,
          finishedAt: null, error: null,
          writerKeys: wt ? [] : writerKeys,
          ...details,
        };
        delete fields.queuePosition;
        delete existingQueued.queuePosition;
        Object.assign(existingQueued, fields);
        this.queuedRunners?.delete(existingQueued.jobId);
        for (const key of existingQueued.writerKeys) this.activeWriters.set(key, existingQueued.jobId);
        bucketReservation.release();
        ops(this).writeStatusSnapshot(existingQueued, { force: true });
        release({ jobId: existingQueued.jobId });
        ops(this).emitStateChange("job_status", { jobId: existingQueued.jobId });
        for (const w of existingQueued.waiters || []) { try { w(); } catch {} }
        return existingQueued;
      }
      const job = {
        jobId, role, slot, title, cwd,
        promptPreview: String(prompt || "").trim().slice(0, 4000),
        longRunGoal: initialLongRunGoal(prompt),
        taskSummary: String(summary || "").replace(/\s+/g, " ").trim().slice(0, 1200),
        ...(conversationId && { conversationId }),
        ...(clientAttribution && { client: clientAttribution }),
        ...idempotency,
        selectionMode, requestedEffort, appliedEffort: "",
        engine: model.engine, modelId: model.id,
        modelDisplayName: ops(this).displayModelName(model),
        channelName: model.channelName || "",
        concurrencyBucket: bucketReservation.bucket.key,
        ...(model.channelId && { channelId: model.channelId }),
        ...(model.queueKey && { queueKey: model.queueKey }),
        ...(accountProfileId && { accountProfileId }),
        sessionId, status: "running",
        startedAt: now, lastActivityAt: now, lastCheckinAt: now, lastLongRunAt: now, lastSummary: "",
        logPath: jobLogPath(this.store, jobId),
        outputPath: ops(this).outputPath(jobId),
        activities: [], result: null, error: null, waiters: [],
        // Only a newly created checkout is independent. A resumed writer owns its original keys.
        writerKeys: wt ? [] : writerKeys,
        ...(admissionContext.getStore()?.requestHash && { requestHash: admissionContext.getStore().requestHash }),
        ...details,
      };
      // Publish synchronously. A failed checkpoint must never own a lock or wake a duplicate caller.
      ops(this).persistInitialJob(job, logHeader, { checkpoint, wt });
      this.jobs.set(jobId, job);
      for (const key of job.writerKeys) this.activeWriters.set(key, jobId);
      bucketReservation.release();
      release({ jobId });
      ops(this).emitStateChange("job_status", { jobId });
      return job;
    },

    reserveCliBucket(model) {
      const bucket = cliConcurrencyBucket(model);
      const cap = resolveCliConcurrencyLimit(this.store, model);
      const running = ops(this).runningJobs()
        .filter((j) => (j.concurrencyBucket || canonicalEntryConcurrencyKey({
          id: j.modelId, queueKey: j.queueKey, channelId: j.channelId, selectedBillingId: j.accountProfileId,
        })) === bucket.key)
        .length;
      const pending = this.pendingBucketAdmissions?.get(bucket.key) || 0;
      if (cap !== null && running + pending >= cap) {
        return {
          blocked: true,
          status: "cli_concurrency_limit",
          code: "CLI_CONCURRENCY_LIMIT",
          concurrencyBucket: bucket.key,
          engine: bucket.engine,
          ...(bucket.channelId && { channelId: bucket.channelId }),
          ...(bucket.modelId && { modelId: bucket.modelId }),
          ...(bucket.queueKey && { queueKey: bucket.queueKey }),
          limit: cap,
          running,
          text: "[CLI_CONCURRENCY_LIMIT] " + bucket.label + " queue-entry concurrency cap reached (" +
            running + "/" + cap + " running" + (pending ? ", " + pending + " starting" : "") +
            "). Route this task to another healthy entry in the queue, or wait for an active job to finish.",
        };
      }
      this.pendingBucketAdmissions ??= new Map();
      this.pendingBucketAdmissions.set(bucket.key, pending + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const remaining = (this.pendingBucketAdmissions?.get(bucket.key) || 0) - 1;
        if (remaining > 0) this.pendingBucketAdmissions.set(bucket.key, remaining);
        else this.pendingBucketAdmissions?.delete(bucket.key);
      };
      return { blocked: false, bucket, release };
    },

    checkEnabled() {
      if (!this.store.settings.enabled) {
        return { blocked: true, message: "A.stand master switch is OFF. External subagents are disabled — handle this task directly or wait for the user to enable A.stand in the side panel." };
      }
      return { blocked: false };
    },

    // Omitted waitSec becomes 0 under asyncBackgroundMode; an explicit waitSec (including 0) always wins.
    effectiveWaitSec(waitSec) {
      if (waitSec === undefined || waitSec === null) return this.store.settings.asyncBackgroundMode === true ? 0 : waitSec;
      return waitSec;
    },

    asyncLaunchText(headline, job, notes = [], wakeMode) {
      const wm = typeof wakeMode === "string" ? wakeMode : wakeMode?.wakeMode;
      const noteLines = notes.length ? `\n${notes.map((n) => `Note: ${n}`).join("\n")}` : "";
      if (wm === "mcp_long_poll") {
        const asyncHintB = this.store?.settings?.asyncBackgroundMode === true
          ? `\n[Async retrieval] asyncBackgroundMode is ON: results are NOT auto-pushed into this chat; call agent_relay_poll(jobIds=["${job.jobId}", ...]) to retrieve the completed output.`
          : "";
        return `${headline} Use agent_relay_poll(jobIds=["${job.jobId}", ...]) to collect results.${asyncHintB}${noteLines}`;
      }
      const asyncHint = this.store?.settings?.asyncBackgroundMode === true
        ? `\n[Async retrieval] asyncBackgroundMode is ON: results are NOT auto-pushed into this chat; call agent_relay_poll(jobIds=["${job.jobId}", ...]) (or run the doorbell command on a wake-capable host) to retrieve the completed output.`
        : "";
      return `${headline} Use agent_relay_poll(jobIds=["${job.jobId}", ...]) to collect results.
Doorbell (zero-token background wakeup): ${ops(this).doorbellCommand(job.jobId)}${asyncHint}${noteLines}`;
    },

    async withAdmission(args, launch) {
      const waitSec = ops(this).effectiveWaitSec(args.waitSec);
      const maxWaitMs = Number.isFinite(args.maxWaitMs) && args.maxWaitMs > 0 ? args.maxWaitMs : MAX_BLOCKING_WAIT_MS;
      const deadline = Date.now() + maxWaitMs;
      const wakeMode = args.wakeMode === "mcp_long_poll" || args.wakeMode === "terminal_doorbell" ? args.wakeMode : undefined;
      ops(this).pruneFinishedJobs();
      // A raised maxConcurrency or memory protection toggle takes effect before admission.
      ops(this).syncProcessBudget?.();
      ops(this).syncMemoryProtection?.();
      const clientAttribution = sanitizeClientContext(args.clientContext);
      const suppliedKey = args.idempotencyKey;
      if (suppliedKey !== undefined && typeof suppliedKey !== "string") {
        throw new TypeError("idempotencyKey must be a string.");
      }
      const idempotencyKey = suppliedKey?.trim();
      if (idempotencyKey?.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        throw new RangeError(`idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters.`);
      }
      const clientName = args.clientContext?.name;
      const baseScope = clientAttribution?.clientId || (typeof clientName === "string" && clientName.trim()) || "default";
      const convScope = sanitizeConversationId(args.conversationId);
      const mcpScope = clientAttribution?.mcpSessionId || "";
      const idempotencyScope = convScope
        ? `${baseScope}::conv:${convScope}`
        : mcpScope
          ? `${baseScope}::sess:${mcpScope}`
          : baseScope;
      const inheritedHash = admissionContext.getStore()?.requestHash;
      const requestHash = inheritedHash || computeRequestHash(args);
      const idempotency = idempotencyKey ? { idempotencyKey, idempotencyScope } : null;
      const indexKey = idempotency && idempotencyIndexKey(idempotency);
      const requestKey = `${idempotencyScope}:${mcpScope}:${requestHash}`;
      this.idempotencyJobs ??= new Map();
      this.idempotencyHashes ??= new Map();
      this.activeRequestJobs ??= new Map();

      if (indexKey) {
        const entry = this.idempotencyJobs.get(indexKey);
        const knownHash = entryRequestHash(entry) || this.idempotencyHashes.get(indexKey) || "";
        if (entry && knownHash && knownHash !== requestHash) {
          const existingId = entryJobId(entry);
          return {
            blocked: true,
            status: "idempotency_conflict",
            code: "IDEMPOTENCY_CONFLICT",
            jobId: existingId,
            text: `[IDEMPOTENCY_CONFLICT] idempotencyKey "${idempotencyKey}" is already bound to a different request` +
              `${existingId ? ` (job ${existingId})` : ""}. Use a fresh idempotencyKey for a different prompt, cwd or mode.`,
          };
        }
        if (typeof entry === "string" || (entry && entry.jobId && typeof entry.then !== "function")) {
          const entryId = entryJobId(entry);
          const job = this.jobs.get(entryId) || ops(this).readJobSnapshot(entryId);
          if (job?.jobId === entryId) {
            return ops(this).replayJob(job, { waitSec, deadline, onHeartbeat: args.onHeartbeat, wakeMode, maxWaitMs });
          }
          this.idempotencyJobs.delete(indexKey);
        } else if (entry) {
          const outcome = await entry;
          // A delegated review synchronously hands its admission over to ask().
          if (outcome?.delegated) return ops(this).withAdmission(args, launch);
          if (outcome && "error" in outcome) throw outcome.error;
          if (!outcome?.jobId) return outcome?.result;
          const job = this.jobs.get(outcome.jobId) || ops(this).readJobSnapshot(outcome.jobId);
          if (job) return ops(this).replayJob(job, { waitSec, deadline, onHeartbeat: args.onHeartbeat, wakeMode, maxWaitMs });
          return ops(this).withAdmission(args, launch);
        }
      } else {
        // Item 3D duplicate dispatch protection: only ACTIVE jobs without an explicit key merge.
        const activeEntry = this.activeRequestJobs.get(requestKey);
        if (typeof activeEntry === "string") {
          const job = this.jobs.get(activeEntry);
          if (job && isActiveStatus(job.status)) {
            return ops(this).replayJob(job, {
              waitSec, deadline, onHeartbeat: args.onHeartbeat, wakeMode, maxWaitMs, duplicateProtected: true,
            });
          }
          this.activeRequestJobs.delete(requestKey);
        } else if (typeof activeEntry?.then === "function") {
          const outcome = await activeEntry.catch(() => null);
          const jobId = outcome?.jobId || activeEntry.jobId;
          const job = jobId ? this.jobs.get(jobId) : null;
          if (job && isActiveStatus(job.status)) {
            return ops(this).replayJob(job, {
              waitSec, deadline, onHeartbeat: args.onHeartbeat, wakeMode, maxWaitMs, duplicateProtected: true,
            });
          }
        }
      }

      const gate = ops(this).checkEnabled();
      if (gate.blocked) return { blocked: true, text: gate.message };

      const reservation = Symbol();
      this.pendingAdmissions.add(reservation);
      let resolvePending;
      const pendingPromise = new Promise((resolve) => { resolvePending = resolve; });
      pendingPromise.requestHash = requestHash;
      if (indexKey) { this.idempotencyJobs.set(indexKey, pendingPromise); this.idempotencyHashes.set(indexKey, requestHash); }
      else this.activeRequestJobs.set(requestKey, pendingPromise);
      let released = false;
      const release = (outcome = {}) => {
        const first = !released;
        released = true;
        this.pendingAdmissions.delete(reservation);
        if (outcome?.jobId) {
          pendingPromise.jobId = outcome.jobId;
          if (indexKey) { this.idempotencyJobs.set(indexKey, outcome.jobId); this.idempotencyHashes.set(indexKey, requestHash); }
          else this.activeRequestJobs.set(requestKey, outcome.jobId);
        } else if (first) {
          if (indexKey) { this.idempotencyJobs.delete(indexKey); this.idempotencyHashes.delete(indexKey); }
          else this.activeRequestJobs.delete(requestKey);
        }
        if (first) resolvePending(outcome);
      };
      release.dropPending = () => { this.pendingAdmissions.delete(reservation); };
      let outcome;
      try {
        let result = await admissionContext.run({ requestHash, wakeMode }, () =>
          launch({ waitSec, deadline, clientAttribution, idempotency, release, wakeMode, maxWaitMs }));
        const globalFull = ops(this).runningJobs().length >= (this.store.settings.maxConcurrency || 1);
        const queueable = ["concurrency_limit", "cli_concurrency_limit"].includes(result?.status)
          || (globalFull && ["workspace_busy", "session_busy"].includes(result?.status));
        if (result?.blocked && !result.jobId && queueable && typeof ops(this).enqueueQueuedJob === "function") {
          result = ops(this).enqueueQueuedJob({
            args, launch, blockResult: result, clientAttribution, idempotency,
            wakeMode, maxWaitMs, requestHash, release,
          });
        }
        outcome = result?.jobId ? { result, jobId: result.jobId } : { result };
        return result;
      } catch (error) {
        if (error?.code === "GLOBAL_CAPACITY_FULL" && typeof ops(this).enqueueQueuedJob === "function") {
          const queued = ops(this).enqueueQueuedJob({
            args, launch, blockResult: {
              blocked: true, status: "concurrency_limit", code: "CONCURRENCY_LIMIT", text: error.message,
              concurrencyBucket: error.concurrencyBucket, modelId: error.modelId, engine: error.engine, channelId: error.channelId,
            },
            clientAttribution, idempotency, wakeMode, maxWaitMs, requestHash, release,
          });
          outcome = { result: queued, jobId: queued.jobId };
          return queued;
        }
        outcome = { error };
        throw error;
      } finally {
        release(outcome || {});
      }
    },

    async replayJob(job, { waitSec, deadline, onHeartbeat, wakeMode, maxWaitMs, duplicateProtected = false }) {
      const { jobId } = job;
      const live = this.jobs.has(jobId);
      const active = isActiveStatus(job.status);
      let result;
      if (live && (!active || waitSec !== 0)) {
        result = await this.poll(jobId, { waitSec, onHeartbeat, wakeMode, maxWaitMs });
      } else if (!live && active && waitSec > 0) {
        const end = Math.min(deadline || Date.now() + MAX_BLOCKING_WAIT_MS, Date.now() + waitSec * 1000);
        while (isActiveStatus(job.status) && Date.now() < end) {
          await delay(Math.max(0, Math.min(250, end - Date.now())));
          job = ops(this).readJobSnapshot(jobId) || job;
        }
      }
      if (!result) {
        const output = job.status === "completed" && ops(this).readFinalText(jobId);
        const asyncRetry = active && waitSec === 0;
        const isQueued = job.status === "queued";
        result = {
          status: isQueued ? "queued" : asyncRetry ? "started" : job.status,
          jobId,
          role: job.role,
          slot: job.slot,
          engine: job.engine,
          modelId: job.modelId,
          logPath: job.logPath,
          outputPath: job.outputPath,
          sessionId: job.sessionId || "",
          ...(isQueued && {
            queuePosition: job.queuePosition || 1,
            freeSlots: typeof ops(this).freeSlots === "function" ? ops(this).freeSlots() : 0,
          }),
          ...(job.conversationId && { conversationId: job.conversationId }),
          ...(job.stopReason && { stopReason: job.stopReason }),
          text: isQueued
            ? ops(this).asyncLaunchText(
                `[Queued · async] Job ${jobId} (${job.role}:${job.slot || "default"} · ${job.engine}) is queued (position ${job.queuePosition || 1}).`,
                job, [], wakeMode)
            : asyncRetry
              ? ops(this).asyncLaunchText(`[Started · async] Job ${jobId} (${job.role}:${job.slot} · ${job.engine}) is already running.`, job, [], wakeMode)
              : output ? ops(this).trimOutputIfHuge(output, jobId)
                : `Job ${jobId} is ${job.status}${job.error ? `: ${job.error}` : "."}${job.worktreeNotice || ""}`,
        };
      }
      const text = duplicateProtected
        ? `${DUPLICATE_PROTECTED_PREFIX} Reusing active job ${jobId}; do not launch it again.\n${result.text || ""}`
        : result.text;
      return { ...result, ...(duplicateProtected && { duplicateProtected: true }), text, jobId, deduplicated: true };
    },
  };
}
