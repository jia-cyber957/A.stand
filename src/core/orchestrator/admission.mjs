import { setTimeout as delay } from "node:timers/promises";
import { safeReadCheckpoint } from "./job-persistence.mjs";

export const MAX_BLOCKING_WAIT_MS = 120_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 160;

export function sanitizeConversationId(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const clean = raw.replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 128);
  return clean.length >= 2 ? clean : "";
}

export function cliConcurrencyBucket(model) {
  if (model?.channelId) {
    return {
      key: "channel:" + model.channelId,
      label: model.channelName || model.channelId,
      engine: model.engine || "",
      channelId: model.channelId,
    };
  }
  const engine = model?.engine || "unknown";
  return {
    key: "cli:" + engine,
    label: engine,
    engine: model?.engine || "",
    channelId: "",
  };
}

export function resolveCliConcurrencyLimit(store, model) {
  const bucket = cliConcurrencyBucket(model);
  const overrides = store?.settings?.cliConcurrencyLimits;
  if (overrides && typeof overrides === "object") {
    const direct = overrides[bucket.key];
    if (Number.isSafeInteger(direct) && direct > 0) return direct;
    if (!bucket.channelId) {
      const byEngine = overrides[bucket.engine];
      if (Number.isSafeInteger(byEngine) && byEngine > 0) return byEngine;
    }
  }
  const strategies = Array.isArray(store?.settings?.smartStrategies) ? store.settings.smartStrategies : [];
  const active = strategies.find((s) => s.id === store?.settings?.activeStrategyId);
  if (active?.maxConcurrencyPerCliEnabled === true &&
      Number.isSafeInteger(active.maxConcurrencyPerCli) && active.maxConcurrencyPerCli > 0) {
    return active.maxConcurrencyPerCli;
  }
  return null;
}

// Upstream MCP client attribution carried on a job (v2 daemon). Purely informational.
export function sanitizeClientContext(clientContext) {
  if (!clientContext || typeof clientContext !== "object") return null;
  const clientId = typeof clientContext.clientId === "string" ? clientContext.clientId.trim().slice(0, 64) : "";
  if (!clientId) return null;
  return {
    clientId,
    clientLabel: typeof clientContext.clientLabel === "string" ? clientContext.clientLabel.trim().slice(0, 80) : "",
    iconKey: typeof clientContext.iconKey === "string" ? clientContext.iconKey.trim().slice(0, 40) : "generic",
  };
}

// Pure silence decision shared by the class and tests. Never mutates the job.
// OFF  => the Lead is alerted directly at the silence threshold (no judging call).

export function idempotencyIndexKey({ idempotencyKey, idempotencyScope }) {
  // Encode the tuple so delimiters inside either field cannot alias another caller's key.
  return JSON.stringify([idempotencyScope, idempotencyKey]);
}

export function createAdmissionMethods(ops) {
  return {
    reserveCliBucket(model) {
      const bucket = cliConcurrencyBucket(model);
      const cap = resolveCliConcurrencyLimit(this.store, model);
      const running = ops(this).runningJobs()
        .filter((j) => (j.concurrencyBucket || (j.channelId ? "channel:" + j.channelId : "cli:" + j.engine)) === bucket.key)
        .length;
      const pending = this.pendingBucketAdmissions?.get(bucket.key) || 0;
      if (cap !== null && running + pending >= cap) {
        return {
          blocked: true,
          status: "cli_concurrency_limit",
          code: "CLI_CONCURRENCY_LIMIT",
          engine: bucket.engine,
          ...(bucket.channelId && { channelId: bucket.channelId }),
          limit: cap,
          running,
          text: "[CLI_CONCURRENCY_LIMIT] " + bucket.label + " concurrency cap reached (" +
            running + "/" + cap + " running" + (pending ? ", " + pending + " starting" : "") +
            "). Route this task to another healthy CLI or channel in the queue, or wait for an active job to finish.",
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
        return {
          blocked: true,
          message:
            "A.stand master switch is OFF. External subagents are disabled — handle this task directly or wait for the user to enable A.stand in the side panel.",
        };
      }
      return { blocked: false };
    },

    // Async background mode ("边干边聊"): an omitted waitSec becomes 0 so the chat unlocks instantly.
    // An explicit waitSec (including 0) always wins.
    effectiveWaitSec(waitSec) {
      if (waitSec === undefined || waitSec === null) {
        return this.store.settings.asyncBackgroundMode === true ? 0 : waitSec;
      }
      return waitSec;
    },

    asyncLaunchText(headline, job, notes = []) {
      const noteLines = notes.length ? `\n${notes.map((n) => `Note: ${n}`).join("\n")}` : "";
      return `${headline} Use agent_relay_poll(jobIds=["${job.jobId}", ...]) to collect results.
Doorbell (zero-token background wakeup): ${ops(this).doorbellCommand(job.jobId)}${noteLines}`;
    },

    async withAdmission(args, launch) {
      const waitSec = ops(this).effectiveWaitSec(args.waitSec);
      const deadline = Date.now() + MAX_BLOCKING_WAIT_MS;
      ops(this).pruneFinishedJobs();
      // A raised maxConcurrency must widen the engine process pool before admission.
      ops(this).syncProcessBudget?.();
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
      const idempotencyScope = clientAttribution?.clientId || (typeof clientName === "string" && clientName.trim()) || "default";
      const idempotency = idempotencyKey ? { idempotencyKey, idempotencyScope } : null;
      const indexKey = idempotency && idempotencyIndexKey(idempotency);
      if (indexKey) {
        const entry = this.idempotencyJobs.get(indexKey);
        if (typeof entry === "string") {
          const job = this.jobs.get(entry) || safeReadCheckpoint(ops(this).statusPath(entry));
          if (job?.jobId === entry) return ops(this).replayJob(job, { waitSec, deadline, onHeartbeat: args.onHeartbeat });
          this.idempotencyJobs.delete(indexKey);
        } else if (entry) {
          const outcome = await entry;
          // A delegated review synchronously hands its admission over to ask().
          if (outcome.delegated) return ops(this).withAdmission(args, launch);
          if ("error" in outcome) throw outcome.error;
          if (!outcome.jobId) return outcome.result;
          const job = this.jobs.get(outcome.jobId) || safeReadCheckpoint(ops(this).statusPath(outcome.jobId));
          if (job) return ops(this).replayJob(job, { waitSec, deadline, onHeartbeat: args.onHeartbeat });
          return ops(this).withAdmission(args, launch);
        }
      }

      const gate = ops(this).checkEnabled();
      if (gate.blocked) return { blocked: true, text: gate.message };
      const running = ops(this).runningJobs();
      const pending = this.pendingAdmissions.size;
      if (running.length + pending >= this.store.settings.maxConcurrency) {
        return {
          blocked: true,
          status: "concurrency_limit",
          text: `Concurrency cap reached (${running.length}/${this.store.settings.maxConcurrency} running${pending ? `, ${pending} starting` : ""}: ${running.map((j) => `${j.jobId}:${j.role}`).join(", ")}). Poll or finish an existing job, or raise maxConcurrency in A.stand settings.`,
        };
      }
      const reservation = Symbol();
      this.pendingAdmissions.add(reservation);
      let resolvePending;
      if (indexKey) this.idempotencyJobs.set(indexKey, new Promise((resolve) => { resolvePending = resolve; }));
      const release = (outcome) => {
        if (!this.pendingAdmissions.delete(reservation) || !indexKey) return;
        if (outcome.jobId) this.idempotencyJobs.set(indexKey, outcome.jobId);
        else this.idempotencyJobs.delete(indexKey);
        resolvePending(outcome);
      };
      let outcome;
      try {
        const result = await launch({ waitSec, deadline, clientAttribution, idempotency, release });
        outcome = { result };
        return result;
      } catch (error) {
        outcome = { error };
        throw error;
      } finally {
        release(outcome);
      }
    },

    async replayJob(job, { waitSec, deadline, onHeartbeat }) {
      const { jobId } = job;
      const live = this.jobs.has(jobId);
      let result;
      if (live && (job.status !== "running" || waitSec !== 0)) {
        result = await this.poll(jobId, { waitSec, onHeartbeat });
      } else if (!live && job.status === "running" && waitSec > 0) {
        const end = Math.min(deadline, Date.now() + waitSec * 1000);
        while (job.status === "running" && Date.now() < end) {
          await delay(Math.max(0, Math.min(250, end - Date.now())));
          job = safeReadCheckpoint(ops(this).statusPath(jobId)) || job;
        }
      }
      if (!result) {
        const output = job.status === "completed" && ops(this).readFinalText(jobId);
        const asyncRetry = job.status === "running" && waitSec === 0;
        result = {
          status: asyncRetry ? "started" : job.status,
          jobId,
          role: job.role,
          slot: job.slot,
          engine: job.engine,
          modelId: job.modelId,
          logPath: job.logPath,
          outputPath: job.outputPath,
          sessionId: job.sessionId || "",
          ...(job.conversationId && { conversationId: job.conversationId }),
          ...(job.stopReason && { stopReason: job.stopReason }),
          text: asyncRetry
            ? ops(this).asyncLaunchText(`[Started · async] Job ${jobId} (${job.role}:${job.slot} · ${job.engine}) is already running.`, job)
            : output ? ops(this).trimOutputIfHuge(output, jobId)
              : `Job ${jobId} is ${job.status}${job.error ? `: ${job.error}` : "."}${job.worktreeNotice || ""}`,
        };
      }
      return { ...result, jobId, deduplicated: true };
    },
  };
}
