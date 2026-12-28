import { normalizeWorkspaceKey } from "../paths.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyChannelFailure,
  describeCooldown,
  preflightCodexQuotaCooldowns,
  turnDiagnostic,
} from "../model-cooldown.mjs";
import { initialLongRunGoal } from "../gatekeeper.mjs";
import { isModelChannelEnabled, isModelEnabledForDispatch, MODEL_ENABLE_GUIDANCE } from "../store/models.mjs";
import { isEngineUpgrading, engineLockKind } from "../cli-install/upgrade-lock.mjs";
import { sanitizeConversationId } from "./admission.mjs";
import { modelCooldown, modelHasRunnableAccount } from "./cli-account-rotation.mjs";
import { describeDispatchFailure } from "./dispatch.mjs";
import { buildLocalHandoffBrief } from "./handoff-brief.mjs";
import { attachTurnSigToJob } from "./job-activity.mjs";
import { deriveSessionTitle } from "./prompt.mjs";
import { channelFailureLabel } from "./quota.mjs";
import { formatMappedDriveSandboxHint } from "./worktree.mjs";
import { normalizeEffort } from "../effort.mjs";

export function createReviewMethods(ops) {
  return {
    private: {
      async launchReview({
        cwd,
        targetType = "uncommittedChanges",
        branch,
        sha,
        instructions,
        sessionId: requestedSessionId,
        effort,
        title,
        modelId: requestedModelId,
        conversationId: requestedConversationId,
        clientContext,
        idempotencyKey,
        onHeartbeat,
        checkStrategy,
        strategyVersion,
      }, { waitSec, deadline, clientAttribution, idempotency, release }) {
        const workDir = path.resolve(cwd || process.cwd());
        const cleanRequestedSid = typeof requestedSessionId === "string" ? requestedSessionId.trim() : "";
        const gate = (strategyVersion !== undefined || !cleanRequestedSid) && checkStrategy;
        const blocked = gate && await gate();
        if (blocked) return blocked;
        const explicitTitle = String(title || "").replace(/\s+/g, " ").trim().slice(0, 60);
        const sessionTitle = deriveSessionTitle(title, instructions || `Review (${targetType})`);
        const requestedExisting = cleanRequestedSid ? this.store.getSessionById(cleanRequestedSid) : null;
        const conversationId = sanitizeConversationId(requestedConversationId);
        const roleCfg = this.store.getRoleConfig("oracle");
        const reviewEffort = normalizeEffort(effort, normalizeEffort(roleCfg.effort || "", "medium"));
        if ((roleCfg.queue || []).length === 0) {
          return { blocked: true, text: "No AI models configured for role=oracle." };
        }
        const selection = ops(this).selectModels(roleCfg, requestedModelId, cleanRequestedSid ? requestedExisting : null);
        if (selection.error) {
          return { blocked: true, status: "invalid_model_choice", text: selection.error };
        }
        // The review lane honours the same explicit model whitelist as dispatch.
        const queue = selection.models.filter((model) => isModelEnabledForDispatch(this.store, model));
        if (!queue.length) {
          return {
            blocked: true,
            status: "no_enabled_models",
            text: `[NO_ENABLED_MODELS] None of the oracle review models are checked in A.stand. ${MODEL_ENABLE_GUIDANCE}`,
          };
        }

        this.modelCooldowns.sweep();
        preflightCodexQuotaCooldowns(this.store, queue, this.engines.codex);

        // #28 / D11: lock the review target before any account-level check. `queue[0]` is the
        // explicit/resumed pin (length 1) or the role's primary. A different queue model is never
        // substituted to cover a cooldown; the Lead gets the failure + healthy/quota snapshot.
        const model = queue[0];
        // A disabled API channel follows the same MODEL_UNAVAILABLE path as a cooled model; the
        // review lane never substitutes a different queue model behind the Lead's back.
        if (!isModelChannelEnabled(this.store, model)) {
          return {
            blocked: true,
            ...await describeDispatchFailure(this, {
              role: "oracle",
              model,
              reason: `API channel "${model.channelName || model.providerId || model.id}" is disabled. ` +
                `Re-enable it in 模型供应商 → API 渠道 to dispatch this review.`,
              unavailable: true,
            }),
          };
        }
        if (!modelHasRunnableAccount(this.store, model)) {
          return { blocked: true, status: "no_enabled_accounts",
            text: "[NO_ENABLED_ACCOUNTS] No account is available. Sign in and retry." };
        }
        const targetCooldown = modelCooldown(this.store, model);
        if (targetCooldown) {
          return {
            blocked: true,
            ...await describeDispatchFailure(this, {
              role: "oracle", model, reason: describeCooldown(targetCooldown),
              resumed: selection.resumeForced, unavailable: true,
            }),
          };
        }
        if ((model.mode !== "api" || model.mounted) && isEngineUpgrading(model.engine)) {
          // The shared per-engine lock covers installs AND upgrades of the on-disk binary.
          // An API-channel model never touches that binary, so it is never blocked by it.
          const installing = engineLockKind(model.engine) === "install";
          return {
            blocked: true,
            status: "engine_upgrading",
            text: installing
              ? `[ENGINE_INSTALLING] The "${model.engine}" CLI is being installed right now. Wait for the install to finish and retry; no review was started.`
              : `[ENGINE_UPGRADING] The "${model.engine}" CLI is being upgraded right now. Wait for the upgrade to finish and retry; no review was started.`,
          };
        }

        const cleanSha = typeof sha === "string" ? sha.trim() : "";
        const cleanBranch = typeof branch === "string" ? branch.trim() : "";
        const cleanInstructions = typeof instructions === "string" ? instructions.trim() : "";
        let target = { type: "uncommittedChanges" };
        if (targetType === "baseBranch" && branch) target = { type: "baseBranch", branch };
        else if (targetType === "commit" && sha) target = { type: "commit", sha };
        else if (targetType === "custom" && instructions) target = { type: "custom", instructions };

        const reviewFocus = "Focus on bugs, race conditions, security flaws, and edge cases. Cite exact file:line.";
        let reviewPrompt =
          instructions ||
          `Perform an independent adversarial code review of the ${targetType} in ${workDir}. ${reviewFocus}`;
        if (targetType === "commit" && cleanSha) {
          reviewPrompt = cleanInstructions
            ? `Review target: commit ${cleanSha} in ${workDir}.\n\n${cleanInstructions}`
            : `Perform an independent adversarial code review of commit ${cleanSha} in ${workDir}. ${reviewFocus}`;
        } else if (targetType === "baseBranch" && cleanBranch) {
          reviewPrompt = cleanInstructions
            ? `Review target: changes against base branch ${cleanBranch} in ${workDir}.\n\n${cleanInstructions}`
            : `Perform an independent adversarial code review of changes against base branch ${cleanBranch} in ${workDir}. ${reviewFocus}`;
        }

        // If the locked oracle model is not Codex, delegate through the unified ask pipeline on
        // that exact model (never let ask re-pick a different queue entry).
        if (model.engine !== "codex" || model.mounted) {
          release({ delegated: true });
          return this.ask({
            role: "oracle",
            cwd: workDir,
            prompt: reviewPrompt,
            strategyVersion, checkStrategy,
            sessionId: cleanRequestedSid || undefined,
            title: sessionTitle,
            waitSec,
            effort: reviewEffort,
            modelId: model.queueKey || requestedModelId || model.id,
            conversationId,
            clientContext,
            idempotencyKey,
            onHeartbeat,
            disposable: !cleanRequestedSid,
          });
        }

        // D11: one review turn on the locked Codex model. Account rotation inside the engine
        // adapter is the only fallback; the cross-model degradation loop is intentionally gone.
        const engineId = model.engine;
        const engine = ops(this).getEngine(engineId);
        if (!engine) {
          return {
            blocked: true,
            status: "model_unavailable",
            text: `[MODEL_UNAVAILABLE] Engine ${engineId} is unavailable for the review.`,
          };
        }
        const accountScope = engine.currentAccountScope?.();
        const accountProfileId = model.selectedBillingId || roleCfg.queueAccounts?.[model.id] || "";
        // A resumed review belongs to the account that created the session. Reusing it on the
        // native #1 after a restart would silently cross accounts, so ownership is persisted.
        const existing = requestedExisting;
        const canReuse = Boolean(
          cleanRequestedSid &&
            (!existing || (existing.engine === engineId && existing.modelId === model.id))
        );
        const existingSessionId = canReuse ? cleanRequestedSid : null;

        const bucketReservation = ops(this).reserveCliBucket(model);
        if (bucketReservation.blocked) return bucketReservation;

        const launch = () => {
        const writeKey=normalizeWorkspaceKey(workDir);
        if(this.activeWriters.has(writeKey)) return {blocked:true,status:"workspace_busy",text:"A job is already writing to this workspace."};
        const jobId = `rev_${crypto.randomBytes(4).toString("hex")}`;
        const logPath = path.join(this.store.dataDir, "jobs", `${jobId}.log`);

        const now = Date.now();
        const job = {
          jobId,
          role: "oracle",
          slot: "default",
          title: requestedExisting?.title || sessionTitle,
          promptPreview: reviewPrompt.trim().slice(0, 4000),
          longRunGoal: initialLongRunGoal(reviewPrompt),
          taskSummary: String(instructions || sessionTitle || `Review ${targetType}`).replace(/\s+/g, " ").trim().slice(0, 1200),
          cwd: workDir,
          ...(conversationId && { conversationId }),
          ...(clientAttribution && { client: clientAttribution }),
          ...idempotency,
          selectionMode: selection.mode,
          requestedEffort: reviewEffort,
          appliedEffort: "",
          engine: engineId,
          modelId: model.id,
          modelDisplayName: ops(this).displayModelName(model),
          channelName: model.channelName || "",
          concurrencyBucket: bucketReservation.bucket.key,
          ...(model.channelId && { channelId: model.channelId }),
          ...(accountProfileId && { accountProfileId }),
          sessionId: existingSessionId || "",
          status: "running",
          startedAt: now,
          lastActivityAt: now,
          lastCheckinAt: now,
          lastLongRunAt: now,
          lastSummary: "",
          logPath,
          outputPath: ops(this).outputPath(jobId),
          activities: [],
          result: null,
          error: null,
          waiters: [],
        };
        job.quotaTarget = {
          engine: engineId,
          channelId: model.channelId,
          profileId: existing?.profileId || accountProfileId || "default",
        };
        ops(this).persistInitialJob(job, `[${new Date().toISOString()}] Review ${jobId} started (oracle:default, target=${targetType}, cwd=${workDir})\n`);
        this.jobs.set(jobId, job);
        bucketReservation.release();
        this.activeWriters.set(writeKey,jobId);
        release({ jobId });
        ops(this).emitStateChange("job_status", { jobId });

        ops(this).startStallGatekeeper(job);
        const runPromise = (async () => {
          let settleAccount;
          let handoffNote = "";
          try {
            try {
          let observed=false;
          const onSessionReady = (sid) => {observed=true; return ops(this).onSessionReady(job, sid);};
          const onActivity = attachTurnSigToJob(job, (ev) => { observed=true;return ops(this).recordActivity(job,ev); });
              const turn1Rules = ops(this).roleTurn1Rules(roleCfg, "oracle", !canReuse);
              const reviewOptions = {
                cwd: workDir,
                model,
                effort: reviewEffort,
                existingSessionId,
                existingProfileId: existing?.profileId,
                ...(accountProfileId && !canReuse && { preferredProfileId: accountProfileId }),
                customRules: canReuse ? undefined : turn1Rules,
                target,
                mayReplay: () => !observed && !job.interruptRequested,
            beforeAccountAttempt: () => {
                  if (job.status !== "running" || job.interruptRequested) throw new Error("Interrupt requested");
                },
                isAttemptCurrent: () => job.status === "running" && !job.interruptRequested,
                onProfileSelected: (profileId) => { job.quotaTarget.profileId = profileId; },
                onAccountFailure: (profileId, kind) => {
                  const quotaModel = { engine: engineId, channelId: model.channelId };
                  if (kind === "rate_limit") this.quotaScheduler?.onRateLimited?.(quotaModel, profileId);
                  else if (kind === "quota") this.quotaScheduler?.onQuotaError?.(quotaModel, profileId);
                },
                onSessionReady,
                onActivity,
              };
              {
                // D7 handoff: when the original account is rate-limited and the same model has a
                // healthy backup, keep the same model but export the task log and restart cleanly.
                reviewOptions.onAccountHandoff = (fromProfile, toProfile, error, rotation) => {
                  if (rotation) {
                    job.rotation = rotation;
                    job.failureClass = "hard_wall";
                  }
                  const reason = turnDiagnostic(error);
                  const fromLabel = `${job.modelDisplayName} (${fromProfile})`;
                  const brief = buildLocalHandoffBrief({
                    originalPrompt: reviewPrompt,
                    fromLabel,
                    reason,
                    activities: job.activities,
                    cwd: workDir,
                    lastOutput: job.activities.filter(({ kind }) => kind === "output").at(-1)?.detail,
                  });
                  fs.appendFileSync(job.logPath, `\n[Same-model account handoff]\n${brief}\n`, "utf8");
                  const logPath = ops(this).exportHandoffLog(job);
                  const notice = `The previous account stopped (${rotation?.reason || channelFailureLabel(classifyChannelFailure(error))}). ` +
                    `Its task log is at ${logPath}. Continue the same review target with this handoff context.`;
                  handoffNote = `account handoff from ${fromProfile} to ${toProfile}`;
                  ops(this).recordActivity(job, { type: "fallback", kind: "fallback", status: "done",
                    summary: handoffNote, detail: notice });
                  job.sessionId = "";
                  return {
                    ...reviewOptions,
                    existingSessionId: null,
                    // The handoff starts a BRAND NEW session on another account, so it is a
                    // Turn-1 turn again: the full role rules (custom + compiled Skills/Templates)
                    // must be re-injected instead of the resumed session's reduced rule set.
                    customRules: `${ops(this).roleTurn1Rules(roleCfg, "oracle", true)}\n\n[Account Handoff]\n${notice}`,
                  };
                };
              }
              settleAccount = this.modelCooldowns.beginTurn(model, engine, accountScope);
              const res = await engine.runReview(reviewOptions);

              if (job.status !== "running") return;
              // Native upstream usage: only a reading that names the SAME account, window and
              // unit is applied. The scheduler rejects token counters / percent-only guesses.
              const nativeQuota = res.quotaUsage && typeof res.quotaUsage === "object" ? res.quotaUsage : null;
              if (nativeQuota && Array.isArray(nativeQuota.windows) && nativeQuota.windows.length &&
                  typeof this.quotaScheduler?.applyAccountUsage === "function") {
                await this.quotaScheduler.applyAccountUsage(
                  { engine: engineId, channelId: model.channelId },
                  job.quotaTarget?.profileId || "default",
                  nativeQuota,
                ).catch(() => {});
              }
              job.resolvedModel = res.resolvedModel || model.name;
              job.appliedEffort = res.appliedEffort || "";
              job.reused = Boolean(res.reused);
              job.resumedFromDisk = Boolean(res.resumedFromDisk);
              job.cacheReported = Boolean(res.usage?.cacheReported);
              if (job.interruptRequested || res.interrupted) {
                ops(this).markJobTerminal(job, "interrupted");
                return;
              }
              settleAccount();
              const prevTurns = canReuse && res.sessionId === cleanRequestedSid ? existing?.turns || 0 : 0;
              if (res.sessionId) {
                this.store.setSessionById(res.sessionId, {
                  cwd: workDir,
                  role: "oracle",
                  slot: "default",
                  engine: engineId,
              modelId:model.id, queueKey:model.queueKey,
                  profileId: job.quotaTarget.profileId,
                  modelDisplayName: model.name,
                  resolvedModel: res.resolvedModel,
                  effort: reviewEffort,
                  title: explicitTitle || existing?.title || sessionTitle,
                  turns: prevTurns + 1,
                  lastHitRate: res.usage?.cacheReported ? res.usage.hitRate : null,
                  contextPct: res.usage?.contextPct ?? null,
                });
              }

              this.telemetry.record({
                jobId,
                cwd: workDir,
                role: "oracle",
                slot: "default",
                engine: engineId,
                modelId: model.id,
                modelName: res.resolvedModel,
                requestedEffort: job.requestedEffort,
                appliedEffort: job.appliedEffort,
                sessionId: res.sessionId,
                reused: res.reused,
                resumedFromDisk: Boolean(res.resumedFromDisk),
                elapsedMs: res.elapsedMs,
                cacheReported: res.usage.cacheReported,
                jobKind: "review",
                ...(res.usage?.cacheReported
                  ? {}
                  : {
                      usageSkipReason: String(
                        res.usageUnavailable ||
                          res.usageProvenance?.skipReason ||
                          res.usageProvenance?.projectionSkipReason ||
                          res.usageProvenance?.reason ||
                          "cache-not-reported"
                      ).slice(0, 200),
                    }),
                totalInputTokens: res.usage.totalInputTokens,
                cachedInputTokens: res.usage.cachedInputTokens,
                cacheWriteTokens: res.usage.cacheWriteTokens,
                outputTokens: res.usage.outputTokens,
                hitRate: res.usage.hitRate,
                contextPct: res.usage.contextPct,
              });

              // Never drop the requested tier silently: an engine whose native review
              // path did not report an applied effort gets an explicit receipt note.
              const effortNote = res.appliedEffort
                ? ""
                : `该引擎 review 未应用档位（requestedEffort=${job.requestedEffort}，engine=${engineId} 未回报 appliedEffort）。`;
              if (effortNote) job.effortNote = effortNote;
              const hint = formatMappedDriveSandboxHint({
                platform: process.platform, role: "oracle", engine: engineId, cwd: workDir, activities: job.activities, resultText: res.text,
              });
              const resultText = [res.text, effortNote, hint].filter(Boolean).join("\n\n");
              const safeText = ops(this).trimOutputIfHuge(resultText, jobId);
              const footer = this.formatTelemetryFooter({
                role: "oracle",
                slot: "default",
                engine: engineId,
                resolvedModel: res.resolvedModel,
                sessionId: res.sessionId,
                reused: res.reused,
                resumedFromDisk: Boolean(res.resumedFromDisk),
                fallbackNote: handoffNote || (accountProfileId ? `pinned account ${accountProfileId}` : ""),
                usage: res.usage,
                elapsedMs: res.elapsedMs,
              });
              job.hitRate = res.usage?.cacheReported ? res.usage.hitRate : null;
              job.contextPct = res.usage?.contextPct ?? null;
              job.finalText = resultText === safeText ? "" : `${resultText}\n\n${footer}`;
              job.result = {
                status: "completed",
                jobId,
                sessionId: res.sessionId,
                role: "oracle",
                engine: engineId,
                resolvedModel: res.resolvedModel,
                requestedEffort: job.requestedEffort,
                appliedEffort: job.appliedEffort,
                ...(effortNote && { effortNote }),
                outputPath: ops(this).outputPath(jobId),
                text: `${safeText}\n\n${footer}`,
              };
              ops(this).markJobTerminal(job, "completed");
              return;
            } catch (err) {
              if (job.status !== "running") return;
              const diagnostic = turnDiagnostic(err);
              ops(this).recordActivity(job, { type: "error", summary: diagnostic });
              if (job.interruptRequested) {
                ops(this).markJobTerminal(job, "interrupted", diagnostic);
                return;
              }
              const failureKind = classifyChannelFailure(err);
              if (err?.code !== "SYSTEM_MEMORY_PRESSURE") {
                job.failureClass = this.modelCooldowns.recordFailure(model, failureKind, err, engine, accountScope, settleAccount);
                // Refresh exactly the account that failed, never the default slot.
                const quotaModel = { engine: engineId, channelId: model.channelId };
                const quotaProfileId = job.quotaTarget.profileId || "default";
                // `accountQuotaNotified` means the engine already refreshed this exact account;
                // refreshing again would force a duplicate quota probe.
                if (!err?.accountQuotaNotified) {
                  if (failureKind === "rate_limit") this.quotaScheduler?.onRateLimited?.(quotaModel, quotaProfileId);
                  else if (failureKind === "quota") this.quotaScheduler?.onQuotaError?.(quotaModel, quotaProfileId);
                }
              }
              const failure = await describeDispatchFailure(this, {
                role: "oracle", model, reason: diagnostic, resumed: selection.resumeForced,
                unavailable: Boolean(modelCooldown(this.store, model) || err?.sessionAccountRateLimited ||
                  job.failureClass === "circuit" || (selection.resumeForced && job.failureClass === "hard_wall")),
              });
              if (job.status === "running") ops(this).markJobTerminal(job, "failed", failure.text);
            }
          } finally {
            if (this.activeWriters.get(writeKey)===jobId) this.activeWriters.delete(writeKey);
          settleAccount?.({ isInterrupted: true });
            job.stopGatekeeper?.();
            job.finishedAt = job.finishedAt || Date.now();
            ops(this).writeStatusSnapshot(job, { force: true });
            for (const w of job.waiters) w();
            job.waiters = [];
          }
        })();

        if (waitSec === 0) {
          return {
            status: "started",
            jobId,
            role: "oracle",
            slot: "default",
            engine: job.engine,
            modelId: job.modelId,
            selectionMode: selection.mode,
            logPath,
            outputPath: job.outputPath,
            sessionId: job.sessionId || "",
            ...(conversationId && { conversationId }),
            text: ops(this).asyncLaunchText(
              `[Started · async] Review job ${jobId} (oracle:default · ${job.engine}) launched in background.`,
              job,
              selection.notes
            ),
          };
        }

        return ops(this).waitWithCheckins(job, runPromise, { explicitWaitSec: waitSec, deadline, onHeartbeat });
        };
        try {
          return gate ? await gate(launch) : launch();
        } finally {
          bucketReservation.release();
        }
      },
    },
    public: {
      review(args) {
        return ops(this).withAdmission(args, (admission) => ops(this).launchReview(args, admission));
      },
    },
  };
}
