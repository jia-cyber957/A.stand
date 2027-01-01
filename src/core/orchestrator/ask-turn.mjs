import { releaseJobWriters } from "./admission.mjs";
import { offeredFallback, sameTarget, routeLabel, fallbackNotice, canReplayFailure, tierTarget } from "./api-fallback.mjs";
import { runMounted } from "../../engines/gateway/mount.mjs";
import { appendJobLog } from "../store/job-files.mjs";
import { classifyChannelFailure, turnDiagnostic } from "../model-cooldown.mjs";
import { isBadRequestError, isLocalResourceOrHostFault } from "../error-classify.mjs";
import { isModelChannelEnabled, isModelEnabledForDispatch } from "../store/models.mjs";
import { isEngineUpgrading } from "../cli-install/upgrade-lock.mjs";
import { swapDoubaoAccountVault } from "../cli-profiles.mjs";
import { describeDispatchFailure } from "./dispatch.mjs";
import { modelCooldown, modelHasRunnableAccount } from "./cli-account-rotation.mjs";
import { buildLocalHandoffBrief } from "./handoff-brief.mjs";
import { attachTurnSigToJob } from "./job-activity.mjs";
import { applyTurn1CustomRules, applyTurn1IsolationGuard, buildSoftReadOnlyPromptBlock, buildSoftSteerPrompt } from "./prompt.mjs";
import { channelFailureLabel } from "./quota.mjs";
import { formatMappedDriveSandboxHint } from "./worktree.mjs";
import { resumeTurnPlan, sessionBindingFailure, sessionResumeFailure } from "./session-binding.mjs";

/** A single turn may be soft-steered a few times before it is allowed to settle. */
export const MAX_SOFT_STEER_ROUNDS = 3;

export { resumeTurnPlan, sessionBindingIssue, sessionBindingFailure, sessionResumeFailure, shouldReuseSession, shouldRequireResume } from "./session-binding.mjs";

async function takeSoftSteer(job) {
  const steer = job.softSteer;
  if (!steer) return null;
  const cancellation = await steer.cancellation;
  if (job.softSteer === steer) delete job.softSteer;
  return cancellation.cancelled && !job.interruptRequested && job.status === "running" ? steer : null;
}

export function createAskTurnMethods(ops) {
  return {
    async runAskTurn({
      job, wt, jobId, role, model, cleanRequestedSid, requestedExisting,
      prompt, effectiveCwd, effort, roleCfg, effectiveSandbox, worktreeHint, checkpoint,
      explicitTitle, sessionTitle, cleanSlot, consent, dispatchRevision, disposable = false,
      allowQueueFailover = false,
    }) {
      let terminalStatus = "failed";
      let terminalError = "Unknown subagent execution error";
      try {
        let engineId = model.engine;
        let engine = ops(this).getEngine(engineId);
        if (!engine) throw new Error(`Engine ${engineId} is unavailable.`);
        let accountScope = model.mounted ? "" : engine.currentAccountScope?.();
        const triedEntries = new Set([model.queueKey || model.id]);
        job.quotaTarget = { engine: engineId, channelId: model.channelId, profileId: "default" };
        let roundPrompt = prompt;
        let handoffNote = job.fallbackChain?.at(-1)?.kind === "tier-api" ? fallbackNotice(job) : "";
        let observed = false, hadActivity=false;

        const existing = requestedExisting;
        // #45: a confirmed (or successfully rebuilt) dedicated worktree is the SAME checkout the
        // original session ran in, so it must not disable session reuse. A continuation bound to
        // that checkout is a STRICT resume: adapters that get `requireResume: false` open a new
        // thread/session, so a post-hoc id comparison alone would already have lost the context.
        const boundCheckout = Boolean(wt) && Boolean(cleanRequestedSid);
        const plan = resumeTurnPlan({
          boundCheckout, cleanRequestedSid, checkpoint, existing, effectiveCwd, engineId, modelId: model.id,
        });
        if (plan.issue) throw sessionBindingFailure(plan.issue, jobId);
        const canReuse = !plan.firstTurn;
        let roundSessionId = plan.existingSessionId;
        let roundFirstTurn = plan.firstTurn;
        let roundRequireResume = plan.requireResume;
        job.sessionId = roundSessionId || "";

        // Soft steering continues the selected model on its current session.
        for (;;) {
          // A strict resume (checkpoint restart, bound worktree, or soft steer) must come back as
          // that exact session; a permissive non-worktree continuation keeps its legacy behaviour.
          let expectedSessionId = roundRequireResume ? roundSessionId || undefined : undefined;
          let sessionMismatch = false;
          let settleAccount;
          try {
            const renderPrompt = (task, firstTurn) => {
              const softRo = effectiveSandbox === "read-only" && engine?.descriptor?.capabilities?.readOnlySoftFallback === true;
              const guard = applyTurn1IsolationGuard(
                applyTurn1CustomRules(task, ops(this).roleTurn1Rules(roleCfg, role, firstTurn), firstTurn), firstTurn
              );
              return `${softRo ? `${buildSoftReadOnlyPromptBlock()}\n\n` : ""}${worktreeHint || ""}${guard}`;
            };
            const turnOptions = {
              cwd: effectiveCwd,
              role,
              model,
              effort: effort || roleCfg.effort || "medium",
              sandbox: effectiveSandbox,
              prompt: renderPrompt(roundPrompt, roundFirstTurn),
              existingSessionId: roundSessionId,
              existingProfileId: job.softSteerRounds ? job.quotaTarget.profileId : existing?.profileId,
              // Per-model account pin from roles.{role}.queueAccounts: a fresh turn starts on it.
              ...(job.accountProfileId && !job.softSteerRounds && { preferredProfileId: job.accountProfileId }),
              requireResume: roundRequireResume,
              beforeAccountAttempt: () => {
                if (job.status !== "running" || job.interruptRequested) throw new Error("Interrupt requested");
              },
              isAttemptCurrent: () => job.status === "running" && !job.interruptRequested && !job.softSteer && !sessionMismatch,
              mayReplay: error => (!observed || (!hadActivity && error?.emptyQuotaRefusal === true)) &&
                !error?.partialText && error?.turnStarted !== true && dispatchRevision === this.store.settings?.strategyRevision &&
                !job.interruptRequested && !job.softSteerRounds,
        onProfileSelected: (profileId) => { job.quotaTarget.profileId = profileId; },
              onAccountFailure: (profileId, kind) => {
                const quotaModel = { engine: engineId, channelId: model.channelId };
                if (kind === "rate_limit") this.quotaScheduler?.onRateLimited?.(quotaModel, profileId);
                else if (kind === "quota") this.quotaScheduler?.onQuotaError?.(quotaModel, profileId);
              },
              onSessionReady: (sid) => {
                observed = true;
                if (ops(this).onSessionReady(job, sid, expectedSessionId) === false) sessionMismatch = true;
              },
              onActivity: attachTurnSigToJob(job, (ev) => { hadActivity=true; observed = true; ops(this).recordActivity(job, ev); }),
              ...(disposable && { disposable: true }),
            };
            if (engineId === "doubao") {
              const guards = ops(this).doubaoVaultGuards();
              turnOptions.switchAccount = async (targetProfileId) => {
                const switched = await swapDoubaoAccountVault({ dataDir: this.store.dataDir, targetProfileId, guards: {
                  ...guards, hasRunningJobs: () => guards.hasRunningJobs().filter((id) => id !== jobId),
                } });
                if (!switched.ok) throw new Error(switched.error);
              };
            }
            if (!job.softSteerRounds && !checkpoint) {
              // #38/#45: the same-model hard-wall handoff stays available on a strictly resumed
              // turn. Rotation only reaches this closure after the failure is classified as a
              // confirmed hard wall, and the closure itself starts a fresh session on the SAME
              // model — it never reuses or invents a session id.
              turnOptions.allowExplicitHandoff = true;
              turnOptions.onAccountHandoff = (fromProfile, toProfile, error, rotation) => {
                if (rotation) {
                  job.rotation = rotation;
                  job.failureClass = "hard_wall";
                }
                const reason = turnDiagnostic(error);
                const fromLabel = `${job.modelDisplayName} (${fromProfile})`;
                const brief = buildLocalHandoffBrief({
                  originalPrompt: roundPrompt, fromLabel, reason, activities: job.activities, cwd: effectiveCwd,
                  lastOutput: job.activities.filter(({ kind }) => kind === "output").at(-1)?.detail,
                });
                appendJobLog(job.logPath, `\n[Same-model account handoff]\n${brief}\n`);
                const logPath = ops(this).exportHandoffLog(job);
                const notice = `The previous account stopped (${rotation?.reason || channelFailureLabel(classifyChannelFailure(error))}). ` +
                  `Its task log is at ${logPath}. Read it to recover context for the original continuation request above.`;
                handoffNote = `account handoff from ${fromProfile} to ${toProfile}`;
                ops(this).recordActivity(job, { type: "fallback", kind: "fallback", status: "done",
                  summary: handoffNote, detail: notice });
                job.sessionId = "";
                expectedSessionId = undefined;
                sessionMismatch = false;
                return { ...turnOptions, existingSessionId: null, requireResume: false,
                  prompt: renderPrompt(`${roundPrompt}\n\n[Account Handoff]\n${notice}`, true) };
              };
            }
            settleAccount = this.modelCooldowns.beginTurn(model, engine, accountScope);
            const res = model.mounted ? await runMounted(job,this.store,turnOptions) : await engine.runTurn(turnOptions);
            observed = true; // A post-processing failure must never rerun a completed turn.

            if (job.status !== "running") return;
            if (expectedSessionId && (sessionMismatch || res.sessionId !== expectedSessionId)) {
              sessionMismatch = true;
              throw sessionResumeFailure({
                expected: expectedSessionId, actual: res.sessionId, jobId,
                label: job.softSteerRounds ? "Soft steer" : "Restart",
              });
            }
            // Soft steer (non-Codex): the interrupted turn is not the end of the job — continue it.
            const steer = job.softSteer && await takeSoftSteer(job);
            if (job.status !== "running") return;
            if (steer) {
              roundSessionId = steer.sessionId;
              roundRequireResume = true;
              roundFirstTurn = false;
              roundPrompt = buildSoftSteerPrompt(steer.message, res.text);
              continue;
            }
            job.resolvedModel = res.resolvedModel || model.name;
            job.modelDisplayName = ops(this).formatJobModelDisplay?.(job) || job.modelDisplayName || model.displayName || model.name || job.engine;
            job.appliedEffort = res.appliedEffort || job.requestedEffort;
            job.reused = Boolean(res.reused);
            job.resumedFromDisk = Boolean(res.resumedFromDisk);
            job.cacheReported = Boolean(res.usage?.cacheReported);
            if (job.interruptRequested || res.interrupted) {
              terminalStatus = "interrupted";
              if (job.interruptRequested) {
                terminalError = "";
              } else {
                job.stopReason = res.stopReason || "upstream_cancelled";
                terminalError = res.interruptReason || `[${engineId}] Upstream CLI cancelled the turn (${res.stopReason || "cancelled"})`;
              }
              return;
            }
            settleAccount();
            // Upstream native usage: only apply a reading that names the SAME account, window and
            // unit (absolute remaining or an event-id-scoped deduction). The scheduler rejects
            // token counters / percent-only guesses, so nothing is ever converted into points.
            const nativeQuota = res.quotaUsage && typeof res.quotaUsage === "object" ? res.quotaUsage : null;
            if (nativeQuota && Array.isArray(nativeQuota.windows) && nativeQuota.windows.length &&
                typeof this.quotaScheduler?.applyAccountUsage === "function") {
              await this.quotaScheduler.applyAccountUsage(
                { engine: engineId, channelId: model.channelId },
                job.quotaTarget?.profileId || "default",
                nativeQuota,
              ).catch(() => {});
            }
            const prevTurns = canReuse && res.sessionId === cleanRequestedSid ? existing?.turns || 0 : 0;
            if (res.sessionId) {
              this.store.setSessionById(res.sessionId, {
                cwd: effectiveCwd,
                role,
                slot: cleanSlot,
                engine: engineId,
          modelId:model.id, queueKey:model.queueKey,
                profileId: job.quotaTarget.profileId,
                modelDisplayName: job.modelDisplayName,
                resolvedModel: res.resolvedModel,
                effort: effort || roleCfg.effort || "medium",
                title: explicitTitle || existing?.title || sessionTitle,
                turns: prevTurns + 1,
                lastHitRate: res.usage?.cacheReported ? res.usage.hitRate : null,
                contextPct: res.usage?.contextPct ?? null,
                // Recorded so a follow-up turn can rebuild/verify its dedicated checkout even
                // after a clean worktree was pruned.
                ...(wt && { worktree: wt }),
              });
            }

            this.telemetry.record({
              jobId,
              cwd: effectiveCwd,
              role,
              slot: cleanSlot,
              engine: engineId,
              modelId: model.id,
              modelName: res.resolvedModel,
              requestedEffort: job.requestedEffort,
              appliedEffort: job.appliedEffort,
              sessionId: res.sessionId,
              reused: res.reused,
              resumedFromDisk: res.resumedFromDisk,
              elapsedMs: res.elapsedMs,
              cacheReported: res.usage.cacheReported,
              ...(res.usage?.cacheReported
                ? {}
                : {
                    usageSkipReason: String(
                      res.usageProvenance?.skipReason ||
                        res.usageProvenance?.projectionSkipReason ||
                        res.usageProvenance?.reason ||
                        "cache-not-reported"
                    ).slice(0, 200),
                  }),
              ...(res.usageProvenance?.scope && { usageScope: res.usageProvenance.scope }),
              totalInputTokens: res.usage.totalInputTokens,
              cachedInputTokens: res.usage.cachedInputTokens,
              cacheWriteTokens: res.usage.cacheWriteTokens,
              outputTokens: res.usage.outputTokens,
              hitRate: res.usage.hitRate,
              contextPct: res.usage.contextPct,
            });

            const hint = formatMappedDriveSandboxHint({
              platform: process.platform, role, engine: engineId, cwd: effectiveCwd, activities: job.activities, resultText: res.text,
            });
            const unsupportedTerminal = Array.isArray(res.permissionAudit)
              ? res.permissionAudit.filter((entry) => entry?.reason === "read_only_terminal_unsupported")
              : [];
            const permissionNotice = unsupportedTerminal.length
              ? `\n\n[READ_ONLY_TERMINAL_UNSUPPORTED] ${engineId} did not advertise an enforced read-only terminal mode; ` +
                `${unsupportedTerminal.length} terminal request(s) were rejected. Use an engine with read-only terminal support or inspect files without a shell.`
              : "";
            job.outputChars ??= res.text === "(no response text)" ? 0 : res.text.length;
            const resultText = `${hint ? `${res.text}\n\n${hint}` : res.text}${permissionNotice}`;
            const safeText = ops(this).trimOutputIfHuge(resultText, jobId);
            const footer = this.formatTelemetryFooter({
              role,
              slot: cleanSlot,
              engine: engineId,
              resolvedModel: res.resolvedModel,
              sessionId: res.sessionId,
              reused: res.reused,
              resumedFromDisk: res.resumedFromDisk,
              fallbackNote: handoffNote,
              usage: res.usage,
              usageScope: res.usageProvenance?.scope,
              elapsedMs: res.elapsedMs,
            });
            const compactHint =
              res.usage?.contextPct != null && res.usage.contextPct >= 70
                ? `\n\n[Notice: context window at ${res.usage.contextPct}%. Consider agent_relay_session(action="compact") soon.]`
                : "";

            job.hitRate = res.usage?.cacheReported ? res.usage.hitRate : null;
            job.contextPct = res.usage?.contextPct ?? null;
            job.finalText = resultText === safeText ? "" : `${resultText}\n\n${footer}`;
            job.result = {
              status: "completed",
              jobId,
              sessionId: res.sessionId,
              role,
              slot: cleanSlot,
              engine: engineId,
              resolvedModel: res.resolvedModel,
              reused: res.reused,
              usage: res.usage,
              elapsedMs: res.elapsedMs,
              outputPath: ops(this).outputPath(jobId),
              text: `${safeText}${compactHint}\n\n${footer}`,
            };
            terminalStatus = "completed";
            terminalError = "";
            return;
          } catch (err) {
            if (err?.guardHeld === true) job.teardownUnverified = true;
            if (job.status !== "running") return;
            // A soft steer cancels the live turn; adapters surface that as a rejection. Resume instead.
            const steer = job.softSteer && await takeSoftSteer(job);
            if (job.status !== "running") return;
            const partialText = !sessionMismatch && typeof err?.partialText === "string" ? err.partialText : "";
            if (steer && !sessionMismatch && !err?.guardHeld && !err?.isPromptTimeout) {
              roundSessionId = steer.sessionId;
              roundRequireResume = true;
              roundFirstTurn = false;
              roundPrompt = buildSoftSteerPrompt(steer.message, partialText);
              continue;
            }
            if (partialText) {
              // Keep progress in the output artifact without publishing a completed result.
              job.finalText = `[Partial output: CLI turn did not complete]\n\n${partialText}`;
              job.outputChars ??= partialText.length;
            }
            const diagnostic = turnDiagnostic(err);
            ops(this).recordActivity(job, { type: "error", summary: diagnostic });
            if (job.interruptRequested) {
              terminalStatus = "interrupted";
              terminalError = diagnostic;
              return;
            }
            if (err?.sessionResumeFailed) {
              // A failed resume is its own readable failure, not a model/quota failure: cooldowns
              // and account rotation must not treat the engine as unhealthy.
              terminalError = diagnostic;
              return;
            }
            const channelFailure = classifyChannelFailure(err);
            const localFault = isLocalResourceOrHostFault(err);
            if (!localFault && !job.teardownUnverified && !sessionMismatch) {
              job.failureClass = this.modelCooldowns.recordFailure(model, channelFailure, err, engine, accountScope, settleAccount);
              // Refresh exactly the account that failed. `job.quotaTarget.profileId` is the profile
              // the rotation proxy actually selected, never a hard-coded "default".
              const quotaModel = { engine: engineId, channelId: model.channelId };
              const quotaProfileId = job.quotaTarget?.profileId || "default";
              if (!err?.accountQuotaNotified) {
                if (channelFailure === "rate_limit") this.quotaScheduler?.onRateLimited?.(quotaModel, quotaProfileId);
                else if (channelFailure === "quota") this.quotaScheduler?.onQuotaError?.(quotaModel, quotaProfileId);
              }
            }
            let guard = "";
            const quotaFailure = channelFailure === "quota" || channelFailure === "rate_limit";
            const canReplay = !cleanRequestedSid && !checkpoint && !sessionMismatch && roundFirstTurn &&
              !roundSessionId && !observed && dispatchRevision === this.store.settings?.strategyRevision &&
              !isBadRequestError(err) && canReplayFailure(err, job, quotaFailure);
            if (consent && quotaFailure) {
              const status = Number(err.status ?? err.statusCode ?? err.response?.status);
              const limited = status === 429 ? job.quotaTarget.profileId : undefined;
              const target = offeredFallback(this.store,model,limited);
              if (canReplay && sameTarget(consent,target)) {
                const nextEngine = ops(this).getEngine(target.engine);
                if (nextEngine) {
                  Object.assign(job, routeLabel(model,target), { engine:target.engine, modelId:target.id,
                    modelDisplayName:ops(this).displayModelName(target),
                    quotaTarget:{engine:target.engine,channelId:target.channelId,profileId:"default"} });
                  delete job.accountProfileId;
                  handoffNote=fallbackNotice(job);
                  ops(this).recordActivity(job,{type:"fallback",kind:"fallback",status:"done",summary:handoffNote});
                  consent=null;
                  model=target; engine=nextEngine; engineId=model.engine; accountScope="";
                  continue;
                }
              }
              guard = "\n[API_FALLBACK_NOT_REPLAYED] 无法确认未执行，或仍有可用账号、渠道/策略已变。请核对活动与文件后只派剩余步骤。";
            }
            // #77: When a fresh, non-pinned turn fails before observing any side effects, automatically
            // walk down the role queue to the next healthy, policy-compliant candidate.
            if (canReplay && allowQueueFailover && this.store.settings.autoFallbackOnLimit !== false) {
              const liveQueue = (this.store.getRoleConfig(role).queue || [])
                .filter((cand) => isModelEnabledForDispatch(this.store, cand));
              const currentKey = model.queueKey || model.id;
              const currentIdx = liveQueue.findIndex((cand) => (cand.queueKey || cand.id) === currentKey);
              const orderedNext = currentIdx >= 0 ? liveQueue.slice(currentIdx + 1) : liveQueue;
              let switched = false;
              for (const cand of orderedNext) {
                const candKey = cand.queueKey || cand.id;
                if (triedEntries.has(candKey)) continue;
                if (!isModelChannelEnabled(this.store, cand)) continue;
                if (!modelHasRunnableAccount(this.store, cand)) continue;
                if (modelCooldown(this.store, cand)) continue;
                if ((cand.mode !== "api" || cand.mounted) && isEngineUpgrading(cand.engine)) continue;
                const nextEngine = ops(this).getEngine(cand.engine);
                if (!nextEngine) continue;
                const nextReservation = ops(this).reserveCliBucket(cand);
                if (nextReservation.blocked) continue;
                const prevName = ops(this).formatJobModelDisplay?.(job) || job.modelDisplayName || model.name || model.id;
                const nextName = ops(this).displayModelName?.(cand) || cand.displayName || cand.name || cand.modelName || cand.id;
                const fromRaw = model.modelName || model.name || model.id;
                const toRaw = cand.modelName || cand.name || cand.id;
                job.fallbackChain = [
                  ...(Array.isArray(job.fallbackChain) ? job.fallbackChain : []),
                  {
                    kind: "queue-failover",
                    fromEngine: engineId,
                    fromModelName: prevName,
                    fromRawModelName: fromRaw,
                    fromModelId: model.id,
                    toEngine: cand.engine,
                    toModelName: nextName,
                    toRawModelName: toRaw,
                    toModelId: cand.id,
                    ...(cand.channelId && { channelId: cand.channelId }),
                    reason: diagnostic,
                  },
                ];
                job.engine = cand.engine;
                job.modelId = cand.id;
                job.modelDisplayName = nextName;
                job.channelName = cand.channelName || "";
                job.concurrencyBucket = nextReservation.bucket.key;
                if (cand.channelId) job.channelId = cand.channelId; else delete job.channelId;
                if (cand.queueKey) job.queueKey = cand.queueKey; else delete job.queueKey;
                if (cand.selectedBillingId) job.accountProfileId = cand.selectedBillingId; else delete job.accountProfileId;
                job.quotaTarget = { engine: cand.engine, channelId: cand.channelId, profileId: cand.selectedBillingId || "default" };
                nextReservation.release();
                handoffNote = `queue failover · ${prevName} → ${nextName}`;
                ops(this).recordActivity(job, { type: "fallback", kind: "fallback", status: "done", summary: handoffNote, detail: diagnostic });
                ops(this).writeStatusSnapshot(job, { force: true });
                triedEntries.add(candKey);
                model = cand;
                engine = nextEngine;
                engineId = cand.engine;
                accountScope = cand.mounted ? "" : nextEngine.currentAccountScope?.();
                consent = tierTarget(this.store, cand);
                switched = true;
                break;
              }
              if (switched) continue;
            }
            const failure = await describeDispatchFailure(this, {
              role, model, reason: diagnostic, resumed: Boolean(cleanRequestedSid),
              unavailable: Boolean(modelCooldown(this.store, model) || err?.sessionAccountRateLimited ||
                job.failureClass === "circuit" || (cleanRequestedSid && job.failureClass === "hard_wall")),
            });
            terminalError = failure.text + guard;
            return;
          } finally {
            settleAccount?.({ isInterrupted: true });
          }
        }
      } catch (err) {
        const failure = await describeDispatchFailure(this, { role, model, reason: turnDiagnostic(err) });
        terminalError = failure.text;
      } finally {
        job.stopGatekeeper?.();
        if (wt) {
          if (job.teardownCheck) await job.teardownCheck;
          ops(this).finalizeWorktree(job, wt);
        }
        if (job.status === "running") ops(this).markJobTerminal(job, terminalStatus, terminalError);
        else if (wt) {
          ops(this).saveJobOutput(job);
          ops(this).writeStatusSnapshot(job, { force: true });
        }
        releaseJobWriters(this.activeWriters, job);
        for (const w of job.waiters) w();
        job.waiters = [];
      }
    },
  };
}
