import { closeAcpClient } from "../acp-base/lifecycle.mjs";
import { emptyTurnError } from "../acp-base/output.mjs";
import { ROLE_SPECS } from "../../core/constants.mjs";
import { normalizeEffort } from "../../core/effort.mjs";
import { cooldownDeadline, isQuotaDepletion, isRateLimit } from "../../core/model-cooldown.mjs";
import { normalizeUsage } from "../../core/telemetry.mjs";
import { UpstreamProtocolError } from "../base.mjs";
import { advertisedAcpEffort, recognizedEffortTier, resolveAcpEffortCandidates } from "./config-options.mjs";
import {
  DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS,
  DEFAULT_PROMPT_DRAIN_TIMEOUT_MS,
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  deferred,
  PromptDeadline,
} from "./prompt-deadline.mjs";
import { AcpResumeIndeterminateError, AcpSessionBusyError, isIndeterminateResumeFailure, isLeakedToolCallsOutput } from "./protocol.mjs";
import { captureAcpProjectionBaseline } from "./projection.mjs";
import { createTurnStream } from "./turn-stream.mjs";
import { resolveTurnUsage } from "./turn-usage.mjs";

/**
 * Run one ACP turn end-to-end: acquire the per-session busy guard, resolve/resume the
 * session, stream `session/update` notifications, race the prompt RPC against the
 * progress deadline + cancel drain, and settle the guard exactly once.
 *
 * Lock-release contract (unchanged): the guard is released in the `finally` only when the
 * ORIGINAL `session/prompt` RPC has settled; otherwise it is handed off to the RPC's own
 * `settle()` callback so a cancelled-but-unacknowledged turn stays guarded.
 */
export async function runAcpTurn(engine, deps, {
  cwd,
  role,
  model,
  effort = "medium",
  sandbox,
  prompt,
  existingSessionId,
  requireResume = false,
  onActivity,
  onSessionReady,
  idleTimeoutMs,
  absoluteTimeoutMs,
  drainTimeoutMs,
  signal,
}) {
  const t0 = Date.now();
  const effectiveEffort = normalizeEffort(effort);
  const permissionMode =
    sandbox === "read-only"
      ? "read-only"
      : sandbox === "danger-full-access"
        ? "danger-full-access"
        : "workspace-write";
  const state = await deps.getClient(model, permissionMode, signal);
  signal?.throwIfAborted();
  const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;

  let sessionId = existingSessionId || "";
  let reused = false;
  let resumedFromDisk = false;

  const reserve = (id) => {
    const { acquired, guard } = deps.acquireGuard(id, state);
    if (!acquired) throw new AcpSessionBusyError(id, "another turn is still active for this session");
    return guard;
  };
  let guard = sessionId ? reserve(sessionId) : null;
  let appliedEffort = "";
  try {
    const recordEffortOpts = (sid, cfgOpts) => {
      const advertised = advertisedAcpEffort(cfgOpts);
      if (advertised) {
        if (!state.sessionEffortOptions) state.sessionEffortOptions = new Map();
        state.sessionEffortOptions.set(sid, advertised);
      }
    };

    if (sessionId && state.loadedSessions.has(sessionId)) {
      reused = true;
    } else if (sessionId) {
      try {
        const resumed = await state.request("session/resume", { sessionId, cwd, mcpServers: [] });
        state.loadedSessions.add(sessionId);
        recordEffortOpts(sessionId, resumed?.configOptions);
        reused = true;
        resumedFromDisk = true;
      } catch (err) {
        if (isIndeterminateResumeFailure(err) || requireResume) {
          throw new AcpResumeIndeterminateError(sessionId, err);
        }
        deps.releaseGuard(guard);
        guard = null;
        sessionId = "";
      }
    }

    if (!sessionId) {
      const created = await state.request("session/new", { cwd, mcpServers: [] });
      sessionId = created?.sessionId;
      if (!sessionId) {
        throw new UpstreamProtocolError("deepseek-harness", state.agentVersion, "session/new", "missing sessionId");
      }
      guard = reserve(sessionId);
      state.loadedSessions.add(sessionId);
      recordEffortOpts(sessionId, created?.configOptions);
      if (model?.source === "dsh" && model?.providerId && model?.modelName) {
        try {
          const setModelRes = await state.request("session/set_config_option", {
            sessionId,
            configId: "model",
            value: JSON.stringify([model.providerId, model.modelName]),
          });
          recordEffortOpts(sessionId, setModelRes?.configOptions);
        } catch {}
      }
    }
    // Apply the tier through whatever config option the upstream actually advertised
    // (`reasoning_effort` / `thought_level` / `effort` / …), nearest-top matched.
    const advertised = state.sessionEffortOptions?.get(sessionId) || null;
    const advertisedValues = Array.isArray(advertised) ? advertised : advertised?.values || null;
    const effortConfigId = (advertised && !Array.isArray(advertised) && advertised.id) || "reasoning_effort";
    const effortCandidates = resolveAcpEffortCandidates(effectiveEffort, advertisedValues);
    for (const candidate of effortCandidates) {
      signal?.throwIfAborted();
      const value = (advertisedValues || []).find((v) => String(v).trim().toLowerCase() === candidate) ?? candidate;
      try {
        await state.request("session/set_config_option", {
          sessionId,
          configId: effortConfigId,
          value,
        });
        // Only a recognised tier may leave this boundary; anything else stays unapplied
        // rather than persisting an arbitrary upstream string into receipts/telemetry.
        appliedEffort = recognizedEffortTier(value) || "";
        break;
      } catch {}
    }
    state.sessionRoles.set(sessionId, permissionMode);
    onSessionReady?.(sessionId);
  } catch (err) {
    if (guard) deps.releaseGuard(guard);
    throw err;
  }

  // Progress-based deadline: declared before the listener so real updates can renew it.
  let deadline = null;
  const stream = createTurnStream({ onActivity, startedAtMs: t0, getDeadline: () => deadline });
  state.listeners.set(sessionId, stream.listener);

  // Capture the projection watermarks BEFORE dispatch so a stale/reused record can never be
  // mistaken for this turn's sample.
  const projectionBaselineRecord = deps.readProjectionRecord(state.dshHome, sessionId);
  const projectionBaseline = captureAcpProjectionBaseline(projectionBaselineRecord?.snapshot);

  let rpcSettled = true;
  let teardownUnverified = false;
  let handedOff = false;
  let drainTimer = null;
  try {
    const prevTurnEnds = deps.countTurnEnds(state.dshHome, sessionId);
    const fullPrompt = reused ? prompt : `[Role Instructions]\n${spec.developerInstructions}\n\n[Task]\n${prompt}`;
    const drainMs = Math.max(100, Number(drainTimeoutMs) || Number(engine.cancelMs) || DEFAULT_PROMPT_DRAIN_TIMEOUT_MS);
    let deadlineReason = "";
    const drainExpired = deferred();
    const clearDrain = () => {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = null;
    };
    const armDrain = () => {
      if (guard.drainArmed) return;
      guard.drainArmed = true;
      // Not unref'd: this timer must deterministically settle the timeout path. It is cleared
      // as soon as the original RPC settles so it can never delay process exit.
      drainTimer = setTimeout(() => drainExpired.resolve({ kind: "drain-expired" }), drainMs);
    };
    deadline = new PromptDeadline({
      idleMs: Number(idleTimeoutMs) || DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
      absoluteMs: Number(absoluteTimeoutMs) || DEFAULT_PROMPT_ABSOLUTE_TIMEOUT_MS,
      onExpire: (reason) => {
        deadlineReason = reason;
        guard.reason = `prompt-${reason}-timeout`;
        guard.timedOut = true;
        // Ask only this session to stop; the client (and any sibling sessions) stays alive.
        deps.sendCancel(state, sessionId, reason);
        armDrain();
      },
    }).start();
    // Manual cancellation from the orchestrator drains the same way a timeout does.
    guard.cancel = () => {
      guard.cancelRequested = true;
      deps.sendCancel(state, sessionId, "manual");
      armDrain();
    };
    const promptRpc = state.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text: fullPrompt }],
      },
      0
    );
    rpcSettled = false;
    const settle = () => {
      rpcSettled = true;
      if (handedOff && !teardownUnverified) deps.releaseGuard(guard);
    };
    promptRpc.then(settle, settle);
    if (guard.cancelRequested || state.earlyCancelSessions?.delete(sessionId)) guard.cancel();
    const outcome = await Promise.race([
      promptRpc.then((r) => ({ kind: "reply", result: r }), (e) => ({ kind: "error", error: e })),
      drainExpired.promise,
    ]);
    clearDrain();

    if (deadlineReason) {
      deadline.stop();
      const acknowledged = outcome.kind !== "drain-expired";
      let teardown;
      if (!acknowledged) {
        guard.teardownPending = closeAcpClient(state, { force: true });
        teardown = await guard.teardownPending;
        teardownUnverified = !teardown.verified;
        // Only verified teardown makes it safe to release the session guard. closeAcpClient
        // rejects every outstanding RPC even if a transport missed the child's exit event.
        if (teardown.verified) rpcSettled = true;
      }
      const timeoutErr = new UpstreamProtocolError(
        "deepseek-harness",
        state.agentVersion,
        "session/prompt",
        `${deadlineReason} deadline exceeded (idle ${deadline.idleMs}ms / absolute ${deadline.absoluteMs}ms); ` +
          (acknowledged
            ? "session/cancel acknowledged by the agent, turn aborted"
            : `session/cancel not acknowledged within ${drainMs}ms; ACP process teardown ${teardown?.verified ? "verified" : "could not be verified"}`)
      );
      timeoutErr.isPromptTimeout = true;
      timeoutErr.timeoutReason = deadlineReason;
      timeoutErr.cancelAcknowledged = acknowledged;
      timeoutErr.guardHeld = !acknowledged && !teardown?.verified;
      timeoutErr.partialText = Array.from(stream.messages.values()).at(-1)?.text || "";
      if (acknowledged && outcome.kind === "error") timeoutErr.cause = outcome.error;
      throw timeoutErr;
    }
    deadline.stop();
    if (guard.cancelRequested && outcome.kind === "drain-expired") {
      guard.teardownPending = closeAcpClient(state, { force: true });
      const teardown = await guard.teardownPending;
      teardownUnverified = !teardown.verified;
      if (teardown.verified) rpcSettled = true;
      const cancelErr = new UpstreamProtocolError(
        "deepseek-harness",
        state.agentVersion,
        "session/prompt",
        `manual session/cancel was not acknowledged within ${drainMs}ms; ACP process teardown was attempted`
      );
      cancelErr.isInterrupted = true;
      cancelErr.cancelAcknowledged = false;
      cancelErr.guardHeld = !teardown.verified;
      cancelErr.partialText = Array.from(stream.messages.values()).at(-1)?.text || "";
      throw cancelErr;
    }
    if (outcome.kind === "error") throw outcome.error;
    const res = outcome.result;
    if (guard.cancelRequested) {
      // Manual cancel acknowledged: return the partial transcript as an interruption.
      stream.finalizeThought();
      stream.finishMessage();
      return {
        sessionId,
        turnId: "",
        reused,
        resumedFromDisk,
        resolvedModel: model?.modelName || "deepseek-harness",
        appliedEffort: appliedEffort || "unapplied",
        text: Array.from(stream.messages.values()).at(-1)?.text.trim() || "(interrupted)",
        stopReason: String(res?.stopReason || "cancelled").toLowerCase(),
        truncated: false,
        interrupted: true,
        usage: normalizeUsage(model?.providerId === "deepseek" ? "deepseek" : "openai", stream.sink.rawUsage),
        usageProvenance: { source: "none", scope: "interrupted", reason: "turn cancelled before telemetry settled" },
        actions: stream.actions,
        elapsedMs: Date.now() - t0,
      };
    }
    if (res?.usage || res?._meta?.usage) {
      stream.sink.rawUsage = { ...(stream.sink.rawUsage || {}), ...(res.usage || res._meta.usage) };
    }
    const { usage, usageProvenance, diskSnap } = await resolveTurnUsage(deps, {
      model,
      state,
      sessionId,
      prevTurnEnds,
      projectionBaseline,
      cwd,
      startedAtMs: t0,
      rawUsage: stream.sink.rawUsage,
      rpcStopReason: res?.stopReason,
    });
    const stopReason = String(res?.stopReason || res?.stop_reason || diskSnap?.lastStopReason || "").toLowerCase();
    const truncatedByMaxTokens =
      stopReason === "max_tokens" || stopReason === "max-tokens" || stopReason === "length";
    stream.finalizeThought();
    stream.finishMessage();
    let finalText = Array.from(stream.messages.values()).at(-1)?.text.trim() || "";
    const hasText = [...stream.messages.values()].some((message) => message.text.trim());
    if (!finalText && hasText) finalText = [...stream.messages.values()].findLast((message) => message.text.trim()).text.trim();
    if (!hasText && !stream.actions.length && !/^(cancelled|canceled|interrupted)$/.test(stopReason)) {
      throw emptyTurnError(engine.id, stopReason, state.stderrRing.join("\n"));
    }
    if (isLeakedToolCallsOutput(finalText)) {
      throw new Error(
        "[PROTOCOL_LEAK] Upstream model emitted raw tool_calls JSON as plain text instead of executing tools; retry or switch model."
      );
    }
    if (truncatedByMaxTokens) {
      const notice =
        `⚠️ [Output truncated: model hit its max_tokens output limit (${stopReason}). Resume with the same sessionId (e.g. "continue") to finish the remaining output.]`;
      finalText = `${finalText}\n\n${notice}`;
      onActivity?.({
        id: `trunc_${String(t0)}`,
        type: "output",
        kind: "output",
        title: "⚠️ 输出已达模型上限 (max_tokens) 被截断",
        status: "error",
        detail: notice,
        summary: "⚠️ 输出已达模型上限 (max_tokens) 被截断",
      });
    }
    return {
      sessionId,
      turnId: "",
      reused,
      resumedFromDisk,
      resolvedModel: model?.modelName || "deepseek-harness",
      appliedEffort: appliedEffort || "unapplied",
      text: finalText,
      stopReason: stopReason || undefined,
      truncated: truncatedByMaxTokens,
      interrupted: /^(cancelled|canceled|interrupted)$/.test(stopReason),
      usage,
      usageProvenance,
      actions: stream.actions,
      elapsedMs: Date.now() - t0,
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (isQuotaDepletion(msg) || /(?:http|status|code)\D{0,8}402\b/i.test(msg)) {
      err.isRateLimit = true;
      err.isQuotaDepleted = true;
    } else if (isRateLimit(msg)) {
      err.isRateLimit = true;
      err.resetsAtMs = cooldownDeadline(err);
    }
    throw err;
  } finally {
    deadline?.stop();
    if (drainTimer) clearTimeout(drainTimer);
    state.listeners.delete(sessionId);
    stream.finishMessage();
    // Close the trailing reasoning block with its exact duration (also on interrupt/error).
    stream.finalizeThought();
    if (rpcSettled && !teardownUnverified) deps.releaseGuard(guard);
    else handedOff = true;
    guard.stopDone.resolve();
  }
}
