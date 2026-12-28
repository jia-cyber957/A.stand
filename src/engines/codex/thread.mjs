import { ROLE_SPECS } from "../../core/constants.mjs";
import { UpstreamProtocolError } from "../base.mjs";

/**
 * Resolve the thread this turn runs on: reuse a loaded thread whose sandbox still
 * matches, resume an existing thread id, or start a new thread. Role instructions
 * and custom rules are only injected on a fresh thread.
 */
export async function ensureCodexThread(engine, ctx, { cwd, role, modelName, existingSessionId, sandbox, customRules, requireResume = false }) {
  await engine.ensureConnected();
  const spec = ROLE_SPECS[role] || ROLE_SPECS.oracle;
  const effectiveSandbox = sandbox || spec.sandbox;

  if (
    existingSessionId &&
    engine.loadedThreads.has(existingSessionId) &&
    engine.threadSandboxes.get(existingSessionId) === effectiveSandbox
  ) {
    engine.threadRoles.set(existingSessionId, role);
    return { sessionId: existingSessionId, reused: true, resumedFromDisk: false };
  }

  if (existingSessionId) {
    try {
      const res = await ctx.request("thread/resume", {
        threadId: existingSessionId,
        cwd,
        sandbox: effectiveSandbox,
        approvalPolicy: "never",
      });
      const tid = res?.thread?.id || existingSessionId;
      engine.loadedThreads.add(tid);
      engine.threadRoles.set(tid, role);
      engine.threadSandboxes.set(tid, effectiveSandbox);
      return {
        sessionId: tid,
        reused: true,
        resumedFromDisk: true,
        resolvedModel: res?.model || modelName || "",
      };
    } catch (err) {
      if (requireResume) throw err;
    }
  }

  const rules = !existingSessionId && customRules?.trim();
  const startParams = {
    cwd,
    sandbox: effectiveSandbox,
    approvalPolicy: "never",
    ephemeral: false,
    developerInstructions: rules
      ? `${spec.developerInstructions}\n\n[Role Custom Rules]\n${rules}\n[/Role Custom Rules]`
      : spec.developerInstructions,
  };
  if (modelName) startParams.model = modelName;

  const res = await ctx.request("thread/start", startParams);
  const tid = res?.thread?.id;
  if (!tid) {
    throw new UpstreamProtocolError("codex", engine.serverVersion, "thread/start", "missing thread.id");
  }
  engine.loadedThreads.add(tid);
  engine.threadRoles.set(tid, role);
  engine.threadSandboxes.set(tid, effectiveSandbox);
  return {
    sessionId: tid,
    reused: false,
    resumedFromDisk: false,
    resolvedModel: res?.model || modelName || "",
  };
}
