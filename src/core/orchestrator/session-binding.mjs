/**
 * #45: the single contract for continuing an already-known engine session.
 *
 * Adapters create a brand-new thread/session when they receive `requireResume: false`, so the
 * decision "which engine session does this turn continue, and is that resume strict?" must be
 * made ONCE, before a model is launched. Both `dispatch` (pre-launch gate) and `ask-turn` (turn
 * entry, including soft-steer re-entry) use these pure helpers.
 */
import { normalizeWorkspaceKey } from "../paths.mjs";
import { canonicalizeLegacyModelId } from "../store/model-refs.mjs";

/** Pool A #53: compare model ids canonically so a hot session recorded under a legacy `*-default` id still resumes after the upgrade. */
export function sameCanonicalModelId(a, b) {
  const canon = (id) => canonicalizeLegacyModelId(id) || id || "";
  return canon(a) === canon(b);
}

/**
 * Decide whether a continuation may reuse the recorded engine session. A dedicated worktree that
 * is usable or was successfully rebuilt is the SAME checkout the session ran in, so it must not
 * disable reuse — only a different checkout cwd, engine or model may.
 */
export function shouldReuseSession({ cleanRequestedSid, existing, effectiveCwd, engineId, modelId }) {
  return Boolean(
    cleanRequestedSid &&
      (!existing || normalizeWorkspaceKey(existing.cwd) === normalizeWorkspaceKey(effectiveCwd)) &&
      (!existing || (existing.engine === engineId && sameCanonicalModelId(existing.modelId, modelId)))
  );
}

/**
 * A continuation bound to a known dedicated checkout is a strict resume. Its recorded cwd, engine
 * and model must still match; anything else is refused BEFORE a model is launched instead of
 * quietly continuing on a fresh engine session in a different checkout or model.
 */
export function sessionBindingIssue({ boundCheckout, cleanRequestedSid, existing, effectiveCwd, engineId, modelId }) {
  if (!boundCheckout || !cleanRequestedSid || !existing) return "";
  if (normalizeWorkspaceKey(existing.cwd) !== normalizeWorkspaceKey(effectiveCwd)) return "session_cwd_mismatch";
  if (existing.engine !== engineId) return "session_engine_mismatch";
  if (!sameCanonicalModelId(existing.modelId, modelId)) return "session_model_mismatch";
  return "";
}

/**
 * Resume strictness is required whenever the turn continues an already-known session bound to a
 * dedicated checkout, or restarts an explicit checkpoint. A fresh entry (`cleanRequestedSid`
 * empty) stays permissive, and a non-worktree continuation keeps its existing contract.
 */
export function shouldRequireResume({ boundCheckout, cleanRequestedSid, checkpoint }) {
  return Boolean(checkpoint) || Boolean(boundCheckout && cleanRequestedSid);
}

/** A binding mismatch is reported before the model starts, with the original job preserved. */
export function sessionBindingFailure(issue, jobId = "") {
  return Object.assign(new Error(
    `[SESSION_BINDING_MISMATCH] The recorded session cannot continue on this dedicated checkout (${issue})` +
    `${jobId ? ` for job ${jobId}` : ""}. No model turn was started; restore the original checkout/model ` +
    `or start a fresh session deliberately.`
  ), { sessionResumeFailed: true, bindingIssue: issue });
}

/**
 * A continuation that asked for a specific engine session and got a different (or missing) one is
 * a failed resume, never a quiet switch to a new session. The original wording is preserved so the
 * failure stays greppable; the diagnostic exit redacts opaque ids.
 */
export function sessionResumeFailure({ expected = "", actual = "", jobId = "", label = "Restart" } = {}) {
  const upstream = String(actual || "").trim();
  return Object.assign(new Error(
    `${label} could not resume session ${expected}. ` +
    `${upstream ? "The engine reported a different upstream session" : "The engine did not return the original session"}` +
    `${jobId ? ` (job ${jobId})` : ""}; the job was stopped instead of silently continuing on a new session, ` +
    `and its checkpoint is preserved. Retry the original job, or pass forceNew=true to start a fresh session deliberately.`
  ), { sessionResumeFailed: true, expectedSessionId: String(expected || ""), actualSessionId: upstream });
}

/**
 * The single decision used by a turn. Either it is refused (`issue`), or it names the exact engine
 * session to continue (`existingSessionId`) with `requireResume` set so the adapter fails closed
 * instead of opening a new thread. `existingSessionId: null` therefore only ever means a
 * deliberate fresh entry.
 */
export function resumeTurnPlan({
  boundCheckout, cleanRequestedSid, checkpoint, existing, effectiveCwd, engineId, modelId,
}) {
  const issue = sessionBindingIssue({
    boundCheckout, cleanRequestedSid, existing, effectiveCwd, engineId, modelId,
  });
  if (issue) return { issue };
  const reuse = shouldReuseSession({ cleanRequestedSid, existing, effectiveCwd, engineId, modelId });
  return {
    issue: "",
    existingSessionId: reuse ? cleanRequestedSid : null,
    requireResume: shouldRequireResume({ boundCheckout, cleanRequestedSid, checkpoint }),
    firstTurn: !reuse,
  };
}