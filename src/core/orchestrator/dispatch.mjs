import { tierTarget, offeredFallback, sameTarget, routeLabel, fallbackNotice } from "./api-fallback.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describeCooldown, preflightCodexQuotaCooldowns } from "../model-cooldown.mjs";

import { normalizeWorkspaceKey } from "../paths.mjs";
import { withDoubaoVaultLock } from "../cli-profiles/doubao-vault.mjs";
import { createJobWorktree, isWorktreeUsable, rebuildJobWorktree } from "../worktree.mjs";
import { sanitizeConversationId } from "./admission.mjs";
import { resumeTurnPlan, sessionBindingFailure } from "./session-binding.mjs";
import { deriveSessionTitle, mergeTurn1Rules } from "./prompt.mjs";
import { modelAccountCooldowns, modelCooldown, modelHasRunnableAccount } from "./cli-account-rotation.mjs";
import { buildQueueQuotaView } from "./strategy-sync.mjs";
import { isModelChannelEnabled, isModelEnabledForDispatch, MODEL_ENABLE_GUIDANCE } from "../store/models.mjs";
import { isEngineUpgrading, engineLockKind } from "../cli-install/upgrade-lock.mjs";
import { executionCapabilities } from "../downstream/execution.mjs";

// Strictness order: read-only (strictest) > workspace-write > danger-full-access (widest).
const SANDBOX_RANK = { "read-only": 0, "workspace-write": 1, "danger-full-access": 2 };
const normalizeSandbox = (value) =>
  typeof value === "string" && Object.hasOwn(SANDBOX_RANK, value) ? value : null;

// Single dispatch gate: an explicitly configured model whitelist only allows checked models,
// while a legacy (unset) engine keeps every discovered model available.
function usableModels(store, role, models) {
  return models.filter(m=>isModelEnabledForDispatch(store,m));
}

export async function describeDispatchFailure(orchestrator, { role, model, reason, resumed = false, unavailable = false }) {
  const { store } = orchestrator;
  const queue = usableModels(store, role, store.getRoleConfig(role).queue);
  const quotas = await buildQueueQuotaView(orchestrator).catch(() => ({ cached: false, items: [] }));
  const cooldowns = queue.map((candidate) => ({
    modelId: candidate.id,
    accounts: modelAccountCooldowns(store, candidate).map(({ profileId, cooldown }) => ({
      profileId,
      ...(cooldown && { reason: cooldown.reason, untilIso: cooldown.untilIso, manualOnly: cooldown.manualOnly,
        ...(cooldown.failStreak && { failStreak: cooldown.failStreak }) }),
    })),
  }));
  const healthy = queue.filter((candidate) => candidate.id !== model?.id &&
    modelHasRunnableAccount(store, candidate) && !modelCooldown(store, candidate));
  const allCooled = queue.length > 0 && queue.every((candidate) => modelCooldown(store, candidate));
  const status = resumed && unavailable ? "session_model_rate_limited"
    : allCooled ? "all_exhausted" : unavailable ? "model_unavailable" : "model_failed";
  const code = { session_model_rate_limited: "SESSION_MODEL_RATE_LIMITED", all_exhausted: "ALL_ENGINES_EXHAUSTED",
    model_unavailable: "MODEL_UNAVAILABLE", model_failed: "MODEL_FAILED" }[status];
  return {
    status,
    text: `[${code}] ${model ? `${model.name || model.id} (${model.id}): ` : ""}${reason}` +
      `\nHealthy alternatives in the ${role} queue: ${healthy.map(({ id, name }) => `${name || id} (${id})`).join(", ") || "(none)"}.` +
      `\nCooldown snapshot: ${JSON.stringify(cooldowns)}` +
      `\nQuota snapshot: ${JSON.stringify(quotas)}`,
  };
}

export function createDispatchMethods(ops) {
  return {
    private: {
      async launchAsk({
        role = "oracle",
        cwd,
        prompt,
        sessionId: requestedSessionId,
        title,
        slot = "default",
        effort,
        sandbox,
        worktree,
        forceNew = false,
        modelId: requestedModelId,
        conversationId: requestedConversationId,
        resumeJobId,
        strategyVersion,
        onHeartbeat,
        checkStrategy,
        disposable = false,
      }, { waitSec, deadline, clientAttribution, idempotency, release, wakeMode, promotingJob }) {
        const checkpoint = resumeJobId ? ops(this).readHandoffJob(resumeJobId) : null;
        if (resumeJobId && (!ops(this).canResumeHandoff(checkpoint) || forceNew || checkpoint.role !== role ||
          (requestedConversationId && checkpoint.conversationId && checkpoint.conversationId !== sanitizeConversationId(requestedConversationId)) ||
          (requestedSessionId && checkpoint.sessionId !== requestedSessionId) ||
          (cwd && !ops(this).matchesHandoffCwd(checkpoint, cwd)))) {
          return { blocked: true, status: "unsafe_resume", text: `Job ${resumeJobId} has no matching restart checkpoint. Preserve the original job, workspace, role, and session.` };
        }
        // A role is not a security boundary. Take the strictest of (checkpoint sandbox on
        // resume, explicit sandbox when passed, and the current global role/setting ceiling),
        // so an old danger-full-access checkpoint never overrides an explicit downgrade and an
        // explicit wider sandbox never relaxes a stricter checkpoint.
        const explicitSandbox = typeof sandbox === "string" && sandbox.trim()
          ? normalizeSandbox(sandbox) || "workspace-write" : null;
        const checkpointSandbox = checkpoint ? normalizeSandbox(checkpoint.sandbox) || "workspace-write" : null;
        const maxSandbox = role === "hephaestus" && this.store.settings.allowHephaestusFullAccess
          ? "danger-full-access" : "workspace-write";
        const candidates = checkpoint
          ? [checkpointSandbox, explicitSandbox].filter(Boolean)
          : [explicitSandbox || "workspace-write"];
        let effectiveSandbox = candidates
          .reduce((min, s) => SANDBOX_RANK[s] < SANDBOX_RANK[min] ? s : min, maxSandbox);
        const checkResumeSandbox = (engine) => {
          if (!checkpoint) return;
          // The global grant may be revoked while awaiting a strategy check or a vault lock.
          // Revoke full access without ever widening the initial decision. Both modes are writers.
          if (effectiveSandbox === "danger-full-access" && !this.store.settings.allowHephaestusFullAccess) {
            effectiveSandbox = "workspace-write";
          }
          if (SANDBOX_RANK[effectiveSandbox] >= SANDBOX_RANK[checkpointSandbox] || executionCapabilities(engine).supportsResumeSandboxTightening) return;
          return {
            blocked: true, status: "unsafe_resume",
            text: `[RESUME_SANDBOX_UNSUPPORTED] ${engine} cannot tighten the sandbox from ${checkpointSandbox} to ${effectiveSandbox} on resume. ` +
              "No job was started. The checkpoint is preserved. Start a fresh session with the requested sandbox.",
          };
        };
        // Refuse before even attempting to rebuild a missing checkout.
        const sandboxBlock = checkResumeSandbox(checkpoint?.engine);
        if (sandboxBlock) return sandboxBlock;
        const isWriter = effectiveSandbox !== "read-only";
        const cleanSlot = (checkpoint?.slot || slot || "default").trim() || "default";
        const cleanRequestedSid =
          checkpoint?.sessionId || (!forceNew && typeof requestedSessionId === "string" ? requestedSessionId.trim() : "");
        const explicitTitle = String(title || "").replace(/\s+/g, " ").trim().slice(0, 60);
        const sessionTitle = deriveSessionTitle(title, prompt);
        const requestedExisting = cleanRequestedSid ? this.store.getSessionById(cleanRequestedSid) || checkpoint : null;
        let workDir = path.resolve(checkpoint?.cwd || cwd || process.cwd());
        let resumeWorktree = null;
        let recordedWorktree = checkpoint?.worktree || requestedExisting?.worktree || null;
        if (!recordedWorktree && cleanRequestedSid && isWriter) {
          // Older session records predate `session.worktree`. The recorded checkout is looked up
          // from the matching old job checkpoint — including the case where the directory still
          // exists but was emptied and its `.git` marker is broken.
          const legacy = ops(this).findSessionWorktree(cleanRequestedSid);
          if (legacy) recordedWorktree = legacy;
        }
        if (isWriter && recordedWorktree) {
          const recordedJobId = recordedWorktree.jobId || path.basename(String(recordedWorktree.worktreeRoot || ""));
          if (isWorktreeUsable(recordedWorktree)) {
            resumeWorktree = { ...recordedWorktree, jobId: recordedJobId, dataDir: this.store.dataDir };
          } else {
            // #45: a clean worktree may have been pruned (or emptied) after the handoff. Rebuild
            // only the same task's recorded branch in its dedicated directory; never fall back to
            // the main tree and never run inside an empty directory.
            const rebuilt = rebuildJobWorktree({
              dataDir: this.store.dataDir,
              worktreeRoot: recordedWorktree.worktreeRoot,
              repoRoot: recordedWorktree.repoRoot,
              branch: recordedWorktree.branch,
              baseHead: recordedWorktree.baseHead,
              relSubdir: recordedWorktree.relSubdir || "",
              jobId: recordedJobId,
            });
            if (!rebuilt.ok) {
              return { blocked: true, status: rebuilt.status, text: rebuilt.text, recovery: rebuilt.recovery };
            }
            resumeWorktree = rebuilt.wt;
            workDir = rebuilt.wt.effectiveCwd;
          }
        }
        if (checkpoint && !fs.existsSync(workDir)) {
          return { blocked: true, status: "unsafe_resume", text: `Original workspace has been removed: ${workDir}` };
        }
        if (requestedExisting?.cwd && normalizeWorkspaceKey(requestedExisting.cwd) !== normalizeWorkspaceKey(workDir)) {
          return { blocked: true, status: "unsafe_resume", text: `Session ${cleanRequestedSid} belongs to ${requestedExisting.cwd}. Use its original workspace.` };
        }
        // #45: a resumed checkout must still be the checkout the session ran in. A record whose
        // effective cwd drifts inside (or out of) the dedicated tree is refused before a model
        // starts, instead of silently continuing in a different part of the project.
        if (resumeWorktree && requestedExisting?.cwd &&
            normalizeWorkspaceKey(resumeWorktree.effectiveCwd) !== normalizeWorkspaceKey(requestedExisting.cwd)) {
          return {
            blocked: true,
            status: "unsafe_resume",
            text: `The recorded worktree cwd ${resumeWorktree.effectiveCwd} does not match session ${cleanRequestedSid}'s original checkout ${requestedExisting.cwd}. ` +
              `No turn was started; repair the session record or start a fresh session.`,
          };
        }

        const { gitRepo, writerKeys, busyWriter } = ops(this).jobWorkspace(workDir, { isWriter, resumeWorktree });

        const checkWorkspace = () => {
          if (cleanRequestedSid && ops(this).runningJobs().some((j) => j.sessionId === cleanRequestedSid || j.requestedSessionId === cleanRequestedSid)) {
            return { blocked: true, status: "session_busy", text: `Session ${cleanRequestedSid} already has an active job.` };
          }
          const busyJob = isWriter && busyWriter();
          if (busyJob && (cleanRequestedSid || !gitRepo?.isGit)) {
            return {
              blocked: true,
              status: "workspace_busy",
              text: `Another job is already writing in ${workDir} (job ${busyJob}). Poll/wait for that job first to avoid concurrent write conflicts.`,
            };
          }
        };
        const initialBlock = checkWorkspace();
        if (initialBlock) return initialBlock;

        const strategyGate = (strategyVersion !== undefined || (!cleanRequestedSid && !resumeJobId)) && checkStrategy;
        const strategyBlock = strategyGate && await strategyGate();
        if (strategyBlock) return strategyBlock;
        const roleCfg = this.store.getRoleConfig(role);
        if ((roleCfg.queue || []).length === 0) {
          return { blocked: true, text: `No AI models configured for role=${role}.` };
        }

        const selection = ops(this).selectModels(roleCfg, requestedModelId, cleanRequestedSid ? requestedExisting : null);
        if (selection.error) {
          return { blocked: true, status: "invalid_model_choice", text: selection.error };
        }
        const queue = usableModels(this.store, role, selection.models);
        if (!queue.length) {
          const disabled = selection.models.filter((model) => !isModelEnabledForDispatch(this.store, model));

          if (disabled.length) {
            return {
              status: "no_enabled_models",
              blocked: true,
              text: `[NO_ENABLED_MODELS] ${disabled.map(({ name, id }) => `${name || id} (${id})`).join(", ")} ` +
                `未在 A.stand「模型供应商」中勾选启用。${MODEL_ENABLE_GUIDANCE}`,
            };
          }
          return {status:"invalid_model_choice",blocked:true,text:"No selected model is available."};
        }
        // A checkpoint is pinned to one target. Also verify the actual queue resolution.
        const targetBlock = checkResumeSandbox(queue[0].engine);
        if (targetBlock) return targetBlock;
        const conversationId = checkpoint?.conversationId || sanitizeConversationId(requestedConversationId);

        this.modelCooldowns.sweep();
        // #45: consume only already-known health here. A missing/stale Codex snapshot refreshes
        // in the background with a bounded deadline; launching never waits for that RPC.
        preflightCodexQuotaCooldowns(this.store, queue, this.engines.codex);

        // Quota discovery yields to other requests. Recheck before reserving the workspace.
        const launchBlock = checkWorkspace();
        if (launchBlock) return launchBlock;

        // #77: When autoFallbackOnLimit is ON and this is a fresh non-pinned queue ask (no explicit
        // modelId), walk down the role queue in order to pick the first healthy, runnable, non-blocked
        // candidate instead of failing immediately on queue[0]. Explicit modelId / pinned sessions /
        // autoFallbackOnLimit=false preserve strict single-target behavior.
        const pinned = Boolean(cleanRequestedSid || checkpoint || requestedSessionId || resumeJobId);
        const allowQueueFailover = !pinned && this.store.settings.autoFallbackOnLimit !== false;
        const canWalkAdmission = allowQueueFailover && !requestedModelId && queue.length > 1;
        const accountUnavailable = () => ({ blocked: true, status: "no_enabled_accounts",
          text: "[NO_ENABLED_ACCOUNTS] No account is available. Sign in and retry." });

        let primary = queue[0];
        let consent = pinned ? null : tierTarget(this.store, primary);
        let routed = consent && offeredFallback(this.store, primary);
        let model = routed || primary;
        let bucketReservation = null;
        let firstAdmissionBlock = null;
        let firstCapacityBlock = null;

        const admissionCandidates = canWalkAdmission ? queue : [queue[0]];
        for (const candidate of admissionCandidates) {
          const candConsent = pinned ? null : tierTarget(this.store, candidate);
          const candRouted = candConsent && offeredFallback(this.store, candidate);
          const candModel = candRouted || candidate;
          const candBoundPlan = resumeTurnPlan({
            boundCheckout: Boolean(resumeWorktree) && Boolean(cleanRequestedSid),
            cleanRequestedSid,
            checkpoint,
            existing: requestedExisting,
            effectiveCwd: resumeWorktree?.effectiveCwd || workDir,
            engineId: candModel.engine || "",
            modelId: candModel.id || "",
          });
          if (candBoundPlan.issue) {
            return {
              blocked: true,
              status: "unsafe_resume",
              text: sessionBindingFailure(candBoundPlan.issue).message,
            };
          }
          if (!isModelChannelEnabled(this.store, candModel)) {
            firstAdmissionBlock ??= {
              blocked: true,
              ...await describeDispatchFailure(this, {
                role,
                model: candModel,
                reason: `API channel "${candModel.channelName || candModel.providerId || candModel.id}" is disabled. ` +
                  `Re-enable it in 模型供应商 → API 渠道 to dispatch this model.`,
                unavailable: true,
              }),
            };
            continue;
          }
          if (!modelHasRunnableAccount(this.store, candModel)) {
            firstAdmissionBlock ??= accountUnavailable();
            continue;
          }
          const candCooldown = modelCooldown(this.store, candModel);
          if (candCooldown) {
            firstAdmissionBlock ??= {
              blocked: true,
              ...await describeDispatchFailure(this, {
                role, model: candModel, reason: describeCooldown(candCooldown), resumed: selection.resumeForced, unavailable: true,
              }),
            };
            continue;
          }
          if ((candModel.mode !== "api" || candModel.mounted) && isEngineUpgrading(candModel.engine)) {
            const installing = engineLockKind(candModel.engine) === "install";
            firstAdmissionBlock ??= {
              status: "engine_upgrading",
              blocked: true,
              text: installing
                ? `[ENGINE_INSTALLING] The "${candModel.engine}" CLI is being installed right now. Wait for the install to finish and retry; no job was started.`
                : `[ENGINE_UPGRADING] The "${candModel.engine}" CLI is being upgraded right now. Wait for the upgrade to finish and retry; no job was started.`,
            };
            continue;
          }
          const candReservation = ops(this).reserveCliBucket(candModel);
          if (candReservation.blocked) {
            firstCapacityBlock ??= candReservation;
            firstAdmissionBlock ??= candReservation;
            continue;
          }
          primary = candidate;
          consent = candConsent;
          routed = candRouted;
          model = candModel;
          bucketReservation = candReservation;
          break;
        }
        if (!bucketReservation) return firstCapacityBlock || firstAdmissionBlock;

        const launchTurn = () => {
          const finalSandboxBlock = checkResumeSandbox(model.engine);
          if (finalSandboxBlock) return finalSandboxBlock;
          const workspaceBlock = checkWorkspace();
          if (routed && !sameTarget(routed, offeredFallback(this.store,primary)))
            return {blocked:true,status:"model_unavailable",text:"保底渠道或主账号状态已更新。请刷新策略后重试。"};
          if (workspaceBlock) return workspaceBlock;
          // Whitelist admission is re-checked after the async quota probe: a settings write that
          // lands while we were waiting must be able to revoke this model before it starts.
          if (!isModelEnabledForDispatch(this.store, model)) {
            return {
              status: "no_enabled_models",
              blocked: true,
              text: `[NO_ENABLED_MODELS] ${model.name || model.id} (${model.id}) 未在 A.stand「模型供应商」中勾选启用。${MODEL_ENABLE_GUIDANCE}`,
            };
          }
          if (!modelHasRunnableAccount(this.store, model)) return accountUnavailable();
          if (primary.queueKey && !this.store.getRoleConfig(role).queue.some(x=>x.queueKey===primary.queueKey &&
              x.selectedBillingId===primary.selectedBillingId && x.tier===primary.tier))
            return {blocked:true,status:"stale_strategy",text:"Queue changed during admission. Refresh selection."};
          if (!isModelChannelEnabled(this.store, model)) {
            // Re-check after the async quota probe: an HTTP toggle may have landed while waiting.
            return describeDispatchFailure(this, {
              role,
              model,
              reason: `API channel "${model.channelName || model.providerId || model.id}" was disabled while preparing this turn.`,
              unavailable: true,
            }).then((failure) => ({ blocked: true, ...failure }));
          }
          if ((model.mode !== "api" || model.mounted) && isEngineUpgrading(model.engine)) {
            // The shared per-engine lock covers installs AND upgrades of the on-disk binary.
            // An API-channel model never touches that binary, so it is never blocked by it.
            const installing = engineLockKind(model.engine) === "install";
            return {
              status: "engine_upgrading",
              blocked: true,
              text: installing
                ? `[ENGINE_INSTALLING] The "${model.engine}" CLI is being installed right now. Wait for the install to finish and retry; no job was started.`
                : `[ENGINE_UPGRADING] The "${model.engine}" CLI is being upgraded right now. Wait for the upgrade to finish and retry; no job was started.`,
            };
          }
          const cooldown = modelCooldown(this.store, model);
          if (cooldown) {
            return describeDispatchFailure(this, {
              role, model, reason: describeCooldown(cooldown), resumed: selection.resumeForced, unavailable: true,
            }).then((failure) => ({ blocked: true, ...failure }));
          }
          // Re-check the resumed checkout at the last moment before the model starts: a branch
          // switch or a deletion while the quota/admission probes ran must never hand the writer
          // a checkout that is no longer this job's registered branch and cwd.
          if (resumeWorktree && !isWorktreeUsable(resumeWorktree)) {
            return {
              blocked: true,
              status: "worktree_identity_mismatch",
              text: `[WORKTREE_IDENTITY_MISMATCH] The recorded worktree ${resumeWorktree.worktreeRoot} is no longer the registered ` +
                `${resumeWorktree.branch || "astand/<jobId>"} checkout of ${resumeWorktree.repoRoot}. No turn was started; ` +
                `inspect the checkout and start a fresh session when it is safe.`,
            };
          }
          const pendingOthers = promotingJob ? this.pendingAdmissions.size : Math.max(0, this.pendingAdmissions.size - 1);
          const rawFree = (this.store.settings.maxConcurrency || 1) - ops(this).runningJobs().length - pendingOthers;
          if (promotingJob ? rawFree <= 0 : rawFree < 0) {
            release.dropPending?.();
            return { blocked: true, status: "concurrency_limit", code: "CONCURRENCY_LIMIT", concurrencyBucket: bucketReservation.bucket.key,
              modelId: model.id, engine: model.engine, channelId: model.channelId || "",
              text: `[CONCURRENCY_LIMIT] Global concurrency cap reached (${ops(this).runningJobs().length}/${this.store.settings.maxConcurrency} running).` };
          }
          const jobId = promotingJob?.jobId || `job_${crypto.randomBytes(4).toString("hex")}`;
          const wt = !cleanRequestedSid && gitRepo?.isGit && (worktree === true || busyWriter())
            ? createJobWorktree({ ...gitRepo, dataDir: this.store.dataDir, jobId })
            : null;
          const activeWt = wt || resumeWorktree;
          const effectiveCwd = activeWt?.effectiveCwd || workDir;
          const worktreeHint = activeWt
            ? `[Git Worktree] You are running in an isolated Git worktree on branch ${activeWt.branch}. Keep edits here and use ephemeral ports (port: 0) for tests.\n`
            : "";

          const job = ops(this).registerJob({
            jobId, role, slot: cleanSlot, title: requestedExisting?.title || sessionTitle,
            prompt, cwd: effectiveCwd, conversationId, clientAttribution, idempotency,
            selectionMode: selection.mode, requestedEffort: effort || roleCfg.effort || "medium",
            model, writerKeys, bucketReservation, release, checkpoint, wt, promotingJob,
            logHeader: `[${new Date().toISOString()}] Job ${jobId} started (${role}:${cleanSlot}, cwd=${workDir})\n`,
            details: {
              originalCwd: checkpoint?.originalCwd || workDir,
              sandbox: effectiveSandbox,
              requestedSessionId: cleanRequestedSid,
              ...(activeWt || checkpoint?.worktree ? { worktree: activeWt || checkpoint.worktree } : {}),
              ...(routed && routeLabel(primary, model)),
              ...(checkpoint?.fallbackChain?.length && { fallbackChain: checkpoint.fallbackChain }),
            },
          });

          if (routed) {
            const summary = fallbackNotice(job);
            selection.notes.push(summary);
            ops(this).recordActivity(job,{type:"fallback",kind:"fallback",status:"done",summary});
          }
          ops(this).startStallGatekeeper(job);
          const runPromise = ops(this).runAskTurn({
            job, wt: activeWt, jobId, role, model, cleanRequestedSid, requestedExisting,
            prompt, effectiveCwd, effort, roleCfg, effectiveSandbox, worktreeHint, checkpoint,
            explicitTitle, sessionTitle, cleanSlot, consent:routed ? null : consent, dispatchRevision:this.store.settings.strategyRevision,
            disposable, allowQueueFailover,
          });
          return { job, jobId, logPath: job.logPath, runPromise };
        };

        // Doubao keeps ONE shared login directory: registering the job must never interleave with
        // an account switch or login. The lock is released right after the job is registered, so
        // `swapDoubaoAccountVault`'s own running-job guard takes over for the rest of the turn.
        const usesDoubao = model.engine === "doubao";
        // Register the job in the same continuation that validates the final strategy snapshot.
        const guardedLaunch = () => strategyGate ? strategyGate(launchTurn) : launchTurn();
        let launched;
        try {
          launched = await (usesDoubao ? withDoubaoVaultLock(guardedLaunch) : guardedLaunch());
        } finally {
          bucketReservation.release();
        }
        if (launched.blocked) return launched;
        const { job, jobId, logPath, runPromise } = launched;

        if (waitSec === 0) {
          return {
            status: "started",
            jobId,
            role,
            slot: cleanSlot,
            engine: job.engine,
            modelId: job.modelId,
            selectionMode: selection.mode,
            logPath,
            outputPath: job.outputPath,
            sessionId: job.sessionId || "",
            ...(conversationId && { conversationId }),
            text: ops(this).asyncLaunchText(
              `[Started · async] Job ${jobId} (${role}:${cleanSlot} · ${job.engine}) launched in background.`,
              job,
              selection.notes,
              wakeMode
            ),
          };
        }

        const receipt = await ops(this).waitWithCheckins(job, runPromise, { explicitWaitSec: waitSec, deadline, onHeartbeat, wakeMode });
        return selection.notes.length ? { ...receipt, text: selection.notes.join("\n") + "\n" + receipt.text } : receipt;
      },

      // Skills / templates compiled for this role, appended to the Turn-1 rules only.
      // Turn 2+ returns "" so a reused session keeps an identical prefix (Prompt Cache).
      roleTurn1Rules(roleCfg, role, isFirstTurn) {
        if (!isFirstTurn || !this.extensionRegistry) return roleCfg?.customRules;
        let compiled = "";
        try {
          compiled = this.extensionRegistry.compileForRole(role)?.promptText || "";
        } catch {
          compiled = "";
        }
        return mergeTurn1Rules(roleCfg?.customRules, compiled);
      },
    },
    public: {
      // `mode: "review"` folds the former standalone review tool into the ask pipeline while
      // keeping Codex's native `review/start` benefits (see review.mjs).
      ask(args) {
        const launch = args?.mode === "review" ? ops(this).launchReview : ops(this).launchAsk;
        return ops(this).withAdmission(args, (admission) => launch.call(this, args, admission));
      },
    },
  };
}
