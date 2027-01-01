import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import { classifyChannelFailure, ModelCooldowns } from "./model-cooldown.mjs";
import { buildProfileLaunchOverlay, ensureProfileDirReady, withDoubaoVaultLock } from "./cli-profiles.mjs";
import { AcpEngine } from "../engines/acp.mjs";
import { ClaudeCodeEngine } from "../engines/claude-code.mjs";
import { ACTIVITY_TAIL_CHARS } from "../engines/acp-base/output.mjs";
import { processBudget, resolveProcessLimit } from "../engines/acp-base/pool.mjs";
import { SystemWatermarkGuard } from "./system-budget.mjs";
import { CodexEngine } from "../engines/codex.mjs";
import { currentCodexAccountScope, normalizeAccountScope } from "../engines/codex/quota.mjs";
import { cooldownResetWindows } from "./orchestrator/quota.mjs";
import { createAdmissionMethods } from "./orchestrator/admission.mjs";
import { createAskTurnMethods } from "./orchestrator/ask-turn.mjs";
import { createCheckinReportMethods } from "./orchestrator/checkin-report.mjs";
import { accountScopeKey, activeDoubaoProfile, enabledProfileIds, profileDirFor, withProfileEnv } from "./orchestrator/cli-account-rotation.mjs";
import { createCliEnginesMethods } from "./orchestrator/cli-engines.mjs";
import { createConnectionsMethods } from "./orchestrator/connections.mjs";
import { createDashboardMethods } from "./orchestrator/dashboard.mjs";
import { createDispatchMethods } from "./orchestrator/dispatch.mjs";
import { createGatekeeperBridgeMethods } from "./orchestrator/gatekeeper-bridge.mjs";
import { createJobActivityMethods } from "./orchestrator/job-activity.mjs";
import { createJobLifecycleMethods } from "./orchestrator/job-lifecycle.mjs";
import { createJobPersistenceMethods } from "./orchestrator/job-persistence.mjs";
import { createJobViewMethods } from "./orchestrator/job-view.mjs";
import { createPerfMethods } from "./orchestrator/perf.mjs";
import { createPollingMethods } from "./orchestrator/polling.mjs";
import { createQueueSchedulerMethods } from "./orchestrator/queue-scheduler.mjs";
import { createQuotaMethods } from "./orchestrator/quota.mjs";
import { createRecoveryMethods } from "./orchestrator/recovery.mjs";
import { createReviewMethods } from "./orchestrator/review.mjs";
import { createSessionOpsMethods } from "./orchestrator/session-ops.mjs";
import { createWorktreeMethods } from "./orchestrator/worktree.mjs";

export { sanitizeHandoffText } from "./gatekeeper.mjs";
export { classifyChannelFailure, describeQueueExhaustion, selectRoleModels } from "./model-cooldown.mjs";
export { sanitizeClientContext } from "./orchestrator/admission.mjs";
export { decideSilence, noteRealProgress, buildTriageActivity } from "./orchestrator/gatekeeper-bridge.mjs";
export { buildLocalHandoffBrief } from "./orchestrator/handoff-brief.mjs";
export { lastMeaningfulAction } from "./orchestrator/job-activity.mjs";
export { summarizeJobPerf } from "./orchestrator/perf.mjs";
export { applyTurn1CustomRules, mergeTurn1Rules } from "./orchestrator/prompt.mjs";
export { formatMappedDriveSandboxHint } from "./orchestrator/worktree.mjs";

const __orchestratorDir = path.dirname(fileURLToPath(import.meta.url));

function isWaitJobScript(candidate) {
  try {
    return path.basename(candidate) === "wait-job.mjs" && fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

// `wait-job.mjs` is shipped next to daemon.mjs by scripts/build.mjs (dist/wait-job.mjs).
// Bundled (<dist>/daemon.mjs): import.meta.url points at dist/daemon.mjs -> same dir.
// Dev (src/core/orchestrator.mjs): -> <repo>/dist/wait-job.mjs, with safe fallbacks.
// Every candidate is verified to be an existing `wait-job.mjs` file so the plugin dir and the
// dev repo both resolve cleanly and never pick an unrelated sibling directory.
export function resolveWaitJobScript() {
  const candidates = [
    path.resolve(__orchestratorDir, "wait-job.mjs"),
    path.resolve(__orchestratorDir, "..", "wait-job.mjs"),
    path.resolve(__orchestratorDir, "..", "dist", "wait-job.mjs"),
    path.resolve(__orchestratorDir, "..", "..", "dist", "wait-job.mjs"),
    path.resolve(__orchestratorDir, "..", "..", "scripts", "wait-job.mjs"),
    path.resolve(__orchestratorDir, "..", "scripts", "wait-job.mjs"),
  ];
  return candidates.find(isWaitJobScript) || path.resolve(__orchestratorDir, "wait-job.mjs");
}

// Method groups share one private interface, wired here without importing each other.
let getPrivateOperations;
function ops(orchestrator) {
  return getPrivateOperations(orchestrator);
}

const admissionMethods = createAdmissionMethods(ops);
const askTurnMethods = createAskTurnMethods(ops);
const checkinReportMethods = createCheckinReportMethods(ops, resolveWaitJobScript);
const cliEnginesMethods = createCliEnginesMethods(ops);
const connectionsMethods = createConnectionsMethods(ops);
const dashboardMethods = createDashboardMethods(ops);
const dispatchMethods = createDispatchMethods(ops);
const gatekeeperBridgeMethods = createGatekeeperBridgeMethods(ops);
const jobActivityMethods = createJobActivityMethods(ops);
const jobLifecycleMethods = createJobLifecycleMethods(ops);
const jobPersistenceMethods = createJobPersistenceMethods(ops);
const jobViewMethods = createJobViewMethods(ops);
const perfMethods = createPerfMethods();
const pollingMethods = createPollingMethods(ops);
const queueSchedulerMethods = createQueueSchedulerMethods(ops);
const quotaMethods = createQuotaMethods();
const recoveryMethods = createRecoveryMethods(ops);
const reviewMethods = createReviewMethods(ops);
const sessionOpsMethods = createSessionOpsMethods(ops, resolveWaitJobScript);
const worktreeMethods = createWorktreeMethods(ops);
const askContext = new AsyncLocalStorage();
const argvSessions = new WeakMap();

function probeWithProfileEnv(resolveOverlay, probe, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let overlay;
    withProfileEnv(() => {
      overlay = resolveOverlay();
      return overlay?.env;
    }, () => {
      signal.removeEventListener("abort", onAbort);
      signal.throwIfAborted();
      return probe(overlay);
    }, signal).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function resolveProbeAccount(store, engineId, scope) {
  if (engineId === "doubao") {
    const profileId = activeDoubaoProfile(store);
    if (!profileId || (scope && scope !== accountScopeKey(engineId, profileId))) return null;
    return {
      run: (probe, signal) => probeWithProfileEnv(() => ({ env: {} }), (overlay) =>
        withDoubaoVaultLock(() => {
          signal.throwIfAborted();
          return activeDoubaoProfile(store) === profileId ? probe(overlay) : false;
        }), signal),
    };
  }
  const runWith = (resolveOverlay) => ({ run: (probe, signal) => probeWithProfileEnv(resolveOverlay, probe, signal) });
  if (!scope || scope === accountScopeKey(engineId, "default")) return runWith(() => ({ env: {} }));
  const profile = store.getCliAccountProfiles?.(engineId)?.find(({ id }) => scope === accountScopeKey(engineId, id));
  if (!profile) {
    if (engineId !== "codex" || !path.isAbsolute(scope) || normalizeAccountScope(scope) !== scope) return null;
    return runWith(() => {
      if (scope === currentCodexAccountScope()) return { env: {} };
      return fs.existsSync(path.join(scope, "auth.json")) ? { env: { CODEX_HOME: scope } } : null;
    });
  }
  const dir = profileDirFor(store, engineId, profile.id);
  if (!dir) return null;
  return runWith(() => {
    const overlay = buildProfileLaunchOverlay(engineId, dir);
    if (!Object.keys(overlay.env).length && !overlay.extraArgs.length) return null;
    ensureProfileDirReady(engineId, dir);
    return overlay;
  });
}

const privateMethods = {
  ...admissionMethods,
  ...askTurnMethods,
  ...checkinReportMethods,
  ...cliEnginesMethods.private,
  ...connectionsMethods.private,
  ...dispatchMethods.private,
  ...gatekeeperBridgeMethods,
  ...jobActivityMethods,
  ...jobLifecycleMethods.private,
  ...jobPersistenceMethods,
  ...jobViewMethods.private,
  ...pollingMethods.private,
  ...queueSchedulerMethods.private,
  ...quotaMethods,
  ...recoveryMethods.private,
  ...reviewMethods.private,
  ...worktreeMethods,
  runAskTurn(args) {
    const { job, wt } = args;
    return askContext.run({ orchestrator: this, job, wt }, () => askTurnMethods.runAskTurn.call(this, args));
  },
  getEngine(engineId, isolated) {
    const engine = cliEnginesMethods.private.getEngine.call(this, engineId, isolated);
    const context = askContext.getStore();
    if (isolated || !engine) return engine;
    const base = engine.baseEngine || engine;
    const managed = context?.orchestrator === this && context.job.status === "running" && typeof base.releaseCwd === "function";
    if (!managed) return engine;
    return new Proxy(engine, {
      get: (target, key) => {
        if (key === "runTurn") {
          return (options) => ops(this).runManagedAcpTurn(context, target, base, options);
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  },
  async runProfiledAcpTurn(engine, base, options) {
    if (engine !== base) return engine.runTurn(options);
    if (!base.supportsLaunchOverlay) return engine.runTurn(options);
    const profiles = enabledProfileIds(this.store, base.id).map((id) => {
      const dir = profileDirFor(this.store, base.id, id);
      return { id, dir, overlay: buildProfileLaunchOverlay(base.id, dir) };
    });
    const argvScoped = ["qoder", "qoder-cn"].includes(base.id);
    if (!argvScoped && !profiles.some(({ overlay }) => overlay.extraArgs.length)) return engine.runTurn(options);
    if (!argvSessions.has(base)) argvSessions.set(base, new Map());
    const sessions = argvSessions.get(base);
    const pinned = options.existingSessionId && sessions.get(options.existingSessionId);
    const candidates = pinned ? profiles.filter(({ id }) => id === pinned) : profiles;
    const pinSession = (sessionId, profileId) => {
      if (!sessionId) return;
      sessions.delete(sessionId);
      sessions.set(sessionId, profileId);
      if (sessions.size > 128) sessions.delete(sessions.keys().next().value);
    };
    let failure;
    for (const { id, dir, overlay } of candidates) {
      const scope = accountScopeKey(base.id, id);
      if (this.store.getActiveCooldown(options.model.id, { accountScope: scope })) continue;
      try {
        if (dir) ensureProfileDirReady(base.id, dir);
        const result = await base.runTurn({ ...options, launchOverlay: overlay,
          onSessionReady: (sid) => {
            pinSession(sid, id);
            options.onSessionReady?.(sid);
          },
          requireResume: options.requireResume || Boolean(options.existingSessionId) });
        pinSession(result.sessionId, id);
        return result;
      } catch (error) {
        const kind = classifyChannelFailure(error);
        if (kind !== "rate_limit" && kind !== "quota") throw error;
        this.modelCooldowns.recordFailure(options.model, kind, error, { currentAccountScope: () => scope }, scope);
        failure = error;
      }
    }
    throw Object.assign(failure || new Error("No enabled ACP account is available for this session."), {
      isRateLimit: true, accountCooldownHandled: true,
    });
  },
  /**
   * Keep the global engine process pool aligned with the configured global
   * concurrency, so a raised `maxConcurrency` never trips `[PROCESS_BUDGET_BUSY]`
   * while the scheduler still admits more jobs. Called at startup and before every
   * admission, so a settings change takes effect without a restart.
   */
  syncProcessBudget() {
    processBudget.setLimit(resolveProcessLimit(this.store?.settings?.maxConcurrency));
    return processBudget.limit;
  },
  /**
   * Align the OS memory watermark guard with the global `memoryProtectionEnabled` toggle.
   * Default OFF so low-RAM hosts are never hard-rejected unless the user opts in.
   */
  syncMemoryProtection() {
    const enabled = this.store?.settings?.memoryProtectionEnabled === true;
    if (enabled) {
      this.watermarkGuard?.start();
      if (this.watermarkGuard) processBudget.attachWatermarkGuard(this.watermarkGuard);
    } else {
      this.watermarkGuard?.stop();
      if (this.watermarkGuard && processBudget.watermarkGuard === this.watermarkGuard) {
        processBudget.attachWatermarkGuard(null);
      }
    }
    return enabled;
  },
  recordActivity(job, entry) {
    if (job.status === "running" && (entry?.kind || entry?.type) === "output" &&
        Number.isSafeInteger(entry.outputChars) && entry.outputChars >= 0) {
      job.streamCounts ??= new Map();
      const previous = entry.id ? job.streamCounts.get(entry.id) || 0 : 0;
      job.outputChars = (job.outputChars || 0) + entry.outputChars - previous;
      if (entry.id) job.streamCounts.set(entry.id, entry.outputChars);
    }
    jobActivityMethods.recordActivity.call(this, job, entry);
  },
  activityFields(entry) {
    return { ...jobActivityMethods.activityFields.call(this, entry),
      ...(Number.isSafeInteger(entry.outputChars) && { outputChars: entry.outputChars }) };
  },
  timelineRow(entry) {
    return { ...jobActivityMethods.timelineRow.call(this, entry),
      ...(Number.isSafeInteger(entry.outputChars) && { outputChars: entry.outputChars }) };
  },
  summarizeJob(job, now) {
    return { ...jobViewMethods.private.summarizeJob.call(this, job, now),
      ...(Number.isSafeInteger(job.outputChars) && { outputChars: job.outputChars, charCount: job.outputChars }) };
  },
};

// Keep the public methods on the original prototype with class-method descriptors.
const publicMethods = {
  refreshCliModels: cliEnginesMethods.public.refreshCliModels,
  invalidateCliCaches: cliEnginesMethods.public.invalidateCliCaches,
  attachQuotaRegistry(registry) {
    this.quotaRegistry = registry;
    this.queueQuotaTargets = null;
  },
  subscribe: jobLifecycleMethods.public.subscribe,
  getPerfSummary: perfMethods.getPerfSummary,
  dismissInterrupted: recoveryMethods.public.dismissInterrupted,
  formatTelemetryFooter: perfMethods.formatTelemetryFooter,
  ask: dispatchMethods.public.ask,
  poll: pollingMethods.public.poll,
  pollMany: pollingMethods.public.pollMany,
  stopJob: jobLifecycleMethods.public.stopJob,
  review(args) {
    return reviewMethods.public.review.call(this, { ...(args || {}), mode: args?.mode || "review" });
  },
  runDoctor: sessionOpsMethods.runDoctor,
  sessionAction(args, doctorOptions) {
    if (args.action === "suspend_wait") {
      return this.suspendWait(args.jobId, args.clientId, { maxWaitMs: args.maxWaitMs, wakeMode: args.wakeMode });
    }
    return sessionOpsMethods.sessionAction.call(this, args, doctorOptions);
  },
  suspendWait: pollingMethods.public.suspendWait,
  buildCheckinReport: checkinReportMethods.buildCheckinReport,
  fetchProviderModels: connectionsMethods.public.fetchProviderModels,
  testConnection: connectionsMethods.public.testConnection,
  getDashboardState: dashboardMethods.getDashboardState,
  getTraySummary: dashboardMethods.getTraySummary,
  listRecentJobs: jobViewMethods.public.listRecentJobs,
  getJobDetail(jobId) {
    const result = jobViewMethods.public.getJobDetail.call(this, jobId);
    if (!result.ok) return result;
    const job = this.jobs.get(jobId);
    const status = job || jobPersistenceMethods.readJobSnapshot.call(this, jobId);
    const charCount = status?.outputChars ?? status?.charCount ?? result.job.activities
      .filter((activity) => (activity.kind || activity.type) === "output")
      .reduce((sum, activity) => sum + (activity.outputChars ?? activity.detail?.length ?? 0), 0);
    if (Number.isSafeInteger(charCount)) {
      result.job.outputChars = charCount;
      result.job.charCount = charCount;
    }
    if (status?.outputVersion) result.job.updatedAt = status.outputVersion;
    result.job.previewTruncated = false;
    if (job?.status === "running" && !result.job.finalText && charCount > ACTIVITY_TAIL_CHARS) {
      const tail = job.activities.filter((activity) => activity.kind === "output")
        .map((activity) => activity.detail).join("").slice(-ACTIVITY_TAIL_CHARS);
      if (tail) {
        result.job.finalText = tail;
        result.job.previewTruncated = true;
      }
    }
    return result;
  },
  shutdown: jobLifecycleMethods.public.shutdown,
  syncProcessBudget() {
    return ops(this).syncProcessBudget();
  },
  syncMemoryProtection() {
    return ops(this).syncMemoryProtection();
  },
  queuedJobs() {
    return ops(this).queuedJobs();
  },
  freeSlots() {
    return ops(this).freeSlots();
  },
  drainQueuedJobs() {
    return ops(this).drainQueuedJobs();
  },
};

export class RelayOrchestrator {
  #operations = Object.fromEntries(
    Object.entries(privateMethods).map(([name, method]) => [name, method.bind(this)])
  );

  static {
    getPrivateOperations = (orchestrator) => orchestrator.#operations;
    for (const [name, method] of Object.entries(publicMethods)) {
      Object.defineProperty(this.prototype, name, { value: method, writable: true, configurable: true });
    }
  }

  constructor(store, telemetry, { extensionRegistry = null } = {}) {
    this.store = store;
    this.telemetry = telemetry;
    this.extensionRegistry = extensionRegistry;
    const builtinEngines = {
      codex: () => new CodexEngine(() => this.store.settings.codexKeepOfficePlugins, { dataDir: store.dataDir }),
      "deepseek-harness": () => new AcpEngine(store.dataDir),
      "claude-code": () => new ClaudeCodeEngine(),
    };
    this.engines = Object.fromEntries(Object.entries(builtinEngines).map(([id, create]) => [id, create()]));
    this.extensibleEngines = new Map(); // engineId -> { sig, engine }
    this.cliModelProbes = new Map(); // engineId -> Promise (non-blocking dashboard discovery)
    this.cliAccountSnapshots = new Map(); // engineId -> last non-sensitive account summary
    this.doctorCliDetection = new Map(); // last detection snapshot for read-only diagnostics
    this.cliAccountProbes = new Map(); // engineId -> Promise (never blocks dashboard state)
    this.shuttingDown = false;
    this.jobs = new Map(); // jobId -> job state
    this.queuedRunners = new Map(); // queued jobId -> non-serialized start thunk
    this.activeRequestJobs = new Map(); // request dedup key -> active jobId or in-flight admission promise
    this.queueSeq = 0;
    this.queueDraining = false;
    this.queueDrainScheduled = false;
    this.pendingAdmissions = new Set();
    this.pendingBucketAdmissions = new Map(); // bucketKey -> pending admission count
    this.idempotencyJobs = new Map(); // scoped key -> pending admission promise or durable jobId
    this.activeWriters = new Map(); // workspaceKey -> jobId
    this.stateListeners = new Set();
    this.watermarkGuard = new SystemWatermarkGuard({
      onSample: (sample) => { void processBudget.handleWatermark(sample).catch(() => {}); },
    });
    ops(this).syncMemoryProtection();
    ops(this).syncProcessBudget();
    ops(this).recoverOrphanedJobs();
    this.modelCooldowns = new ModelCooldowns(store, {
      createCliEngine: (id) => {
        const engine = Object.hasOwn(builtinEngines, id) ? builtinEngines[id]() : ops(this).getEngine(id, true);
        return engine?.baseEngine || engine;
      },
      resolveProbeAccount: (engineId, scope) => resolveProbeAccount(store, engineId, scope),
      resetWindows: cooldownResetWindows,
      onChange: (model, recovered) => {
        if (model.engine === "codex" && recovered) this.engines.codex.latestRateLimits = null;
        ops(this).emitStateChange("model_cooldown");
      },
    });
  }
}
