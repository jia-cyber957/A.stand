import { z } from "zod";

import { errorResult, failureResult, makeHeartbeat } from "./shared.mjs";
import { EFFORT_INPUTS, normalizeEffort } from "../../core/effort.mjs";
import {
  WAKE_MODE_MCP_LONG_POLL,
  WAKE_MODE_TERMINAL_DOORBELL,
  effectiveAskWaitSec,
  resolveBlockingWaitBudget,
  resolveWakeMode,
  stripModeBDoorbellText,
  wakeReplyLine,
} from "../../core/upstream/index.mjs";

const REVIEW_TARGETS = ["uncommittedChanges", "baseBranch", "commit", "custom"];

/**
 * `agent_relay_ask` is the single delegation entry point. `mode: "review"` folds the former
 * standalone `agent_relay_review` tool into this pipeline while keeping Codex's native
 * `review/start` behaviour (see src/core/orchestrator/review.mjs).
 */
export function registerAskTool(server, deps) {
  const { orchestrator, clientContext, recordCall, getStrategyVersion, syncStrategy } = deps;
  // Pool A #49: resolve this session's adaptive wake mode live (factory-provided).
  const wakeInfo = () => deps.getWakeInfo?.() || resolveWakeMode({});
  const wakeupMode = () => deps.getWakeupMode?.() || "batch";
  const budgetOf = (wake) => {
    const live = deps.getWaitBudget?.();
    if (live && Number.isFinite(live.maxWaitSec)) return live;
    return resolveBlockingWaitBudget({ wakeMode: wake.wakeMode, toolTimeoutSec: wake.toolTimeoutSec });
  };

  server.registerTool(
    "agent_relay_ask",
    {
      title: "Delegate task or code review to a persistent external subagent",
      description:
        "Send a task to a persistent external AI subagent ('oracle' advisor/reviewer; 'hephaestus' engineer — BOTH can edit files and use the same working-directory write mutex by default, or parallel Git worktree writers via worktree=true when allowWorktreeParallelWrite is ON). Set mode='review' to run an adversarial code review through Oracle (Codex keeps its native review/start; no cross-model fallback). Respects the master switch, concurrency cap, priority queue and the user's explicit model whitelist. Wake contract: Mode A (terminal_doorbell) async replies include a `node wait-job.mjs` doorbell command; Mode B (mcp_long_poll) never uses a doorbell and collects results by staying in agent_relay_poll until completion.",
      inputSchema: {
        mode: z
          .enum(["ask", "review"])
          .optional()
          .describe("'ask' (default) dispatches a task; 'review' runs an independent Oracle code review of the given scope."),
        role: z.enum(["oracle", "hephaestus"]).optional().default("oracle"),
        cwd: z.string().describe("Absolute workspace directory path."),
        prompt: z
          .string()
          .optional()
          .describe("Required for mode='ask'. Turn 1: goal, constraints, file paths. Turn 2+: concise incremental delta only."),
        sessionId: z
          .string()
          .optional()
          .describe("Optional existing sessionId to resume the same task's context & Prompt Cache. Omit to start a clean new session."),
        title: z
          .string()
          .optional()
          .describe("Optional task title for the status list. Prefer a concise Chinese title of 18 characters or fewer."),
        slot: z
          .string()
          .optional()
          .describe("Optional task slot name. Separate slots do not bypass the workspace write lock."),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(1800)
          .optional()
          .describe(
            "Optional check-in wait in seconds. Pass 0 to launch asynchronously and return jobId immediately on every host (use for true parallel launches). Positive values wait up to the session's dynamic cap limits.maxBlockingWaitSec (120s default; 120–800s depending on the host MCP tool timeout). Adaptive wake (#49): when omitted, Mode A (terminal_doorbell, wake-capable host with async background ON) launches async with a zero-token doorbell; Mode B (mcp_long_poll) blocks up to limits.defaultBlockingWaitSec (120s, or up to 600s on 900s-timeout hosts) and collects unfinished work via agent_relay_poll long-poll."
          ),
        effort: z
          .enum([...EFFORT_INPUTS])
          .optional()
          .describe(
            "Reasoning tier: low | medium | high | max (UI 低/中/高/最高). Omit to use the role default. 'max' is translated to each CLI's native ceiling (e.g. Codex xhigh). Legacy 'off' is accepted and treated as 'low'."
          ),
        sandbox: z
          .enum(["workspace-write", "danger-full-access", "read-only"])
          .optional()
          .describe(
            "Both roles default to workspace-write. 'read-only' enforces read-only execution (and tightens resumed jobs). 'danger-full-access' requires hephaestus and explicit user opt-in; otherwise workspace-write."
          ),
        forceNew: z.boolean().optional(),
        strategyVersion: z.number().int().nonnegative().optional().describe(
          "Optional version from the last strategySync. A stale version blocks dispatch even when concurrent calls arrive."
        ),
        idempotencyKey: z.string().max(160).optional().describe("Reuse the existing job when retrying with the same caller and key."),
        resumeJobId: z.string().optional().describe("Continue a matching host-interrupted job returned by recover, with its original workspace, role and model."),
        modelId: z
          .string()
          .optional()
          .describe(
            "Optional exact queue key from status. When the same model has multiple accounts use its full account-specific key, not just the underlying model id. Use the active strategy prompt, model tiers, and current quota/cooldown from status to choose a model. A resumed session keeps its model. If [STRATEGY_CHANGED] is returned, reselect using the delta and retry."
          ),
        conversationId: z
          .string()
          .optional()
          .describe("Optional opaque conversation/thread id persisted with the job so a later durable handoff can match the exact thread without guessing."),
        worktree: z.boolean().optional().describe(
          "Request an isolated Git worktree (branch astand/<jobId>) for a new task when allowWorktreeParallelWrite is enabled. Use with waitSec=0 to proactively split large independent multi-module work across 2-3 parallel writer jobs on non-overlapping file sets; a busy Git checkout also auto-triggers isolation."
        ),
        targetType: z.enum(REVIEW_TARGETS).optional().describe("mode='review': review scope type (default uncommittedChanges)."),
        branch: z.string().optional().describe("mode='review' + targetType='baseBranch': base branch name."),
        sha: z.string().optional().describe("mode='review' + targetType='commit': exact commit SHA."),
        instructions: z
          .string()
          .optional()
          .describe("mode='review': extra review instructions / custom scope. Also used as the review prompt when provided."),
      },
    },
    async (args, extra) => {
      const mode = args.mode === "review" ? "review" : "ask";
      recordCall("agent_relay_ask", {
        mode,
        role: args.role || "oracle",
        worktree: Boolean(args.worktree),
        resumed: Boolean(args.sessionId),
      });
      const strategyVersion = getStrategyVersion();
      const gate = {
        version: Math.min(args.strategyVersion ?? strategyVersion, strategyVersion),
        explicit: args.strategyVersion !== undefined,
      };
      try {
        if (mode === "ask" && !String(args.prompt || "").trim()) {
          return errorResult("prompt is required unless mode='review'.");
        }
        const baseWake = wakeInfo();
        const budget = budgetOf(baseWake);
        const wake = { ...baseWake, maxWaitSec: budget.maxWaitSec, defaultWaitSec: budget.defaultWaitSec };
        const effectiveWaitSec = effectiveAskWaitSec(wake, args.waitSec);
        const shared = {
        strategyVersion: args.strategyVersion,
        checkStrategy: (dispatch) => syncStrategy(gate, dispatch),
          clientContext: clientContext(),
          onHeartbeat: makeHeartbeat(extra),
          waitSec: effectiveWaitSec,
          maxWaitMs: budget.maxWaitSec * 1000,
          wakeMode: wake.wakeMode,
        };
        const res = mode === "review"
          ? await orchestrator.ask({
              mode: "review",
              role: "oracle",
              cwd: args.cwd,
              targetType: args.targetType || "uncommittedChanges",
              branch: args.branch,
              sha: args.sha,
              instructions: args.instructions,
              ...(args.effort !== undefined && { effort: normalizeEffort(args.effort) }),
              sessionId: args.sessionId,
              title: args.title,
              modelId: args.modelId,
              conversationId: args.conversationId,
              idempotencyKey: args.idempotencyKey,
              waitSec: args.waitSec,
              ...shared,
            })
          : await orchestrator.ask({
              ...args,
              ...(args.effort !== undefined && { effort: normalizeEffort(args.effort) }),
              mode: "ask",
              ...shared,

            });
        if (res.status === "strategy_changed") {
          return {
            content: [{ type: "text", text: `${res.text}\n${wakeReplyLine(wake, { wakeupMode: wakeupMode() })} wakeMode=${wake.wakeMode}` }],
            structuredContent: { ...res, wakeMode: wake.wakeMode },
          };
        }
        // Pool A #49 Mode B honesty: the orchestrator's async text always carries a doorbell
        // line. A non-terminal host must never be promised an automatic background wakeup,
        // so strip that line and replace it with the standard long-poll guidance.
        // Only append wake/poll guidance when the job is still running (async/check-in);
        // completed/failed turns already returned their final output and match saved finalText.
        const isTerminal = res.status === "completed" || res.status === "failed" || res.status === "interrupted";
        let replyText = wake.wakeMode === WAKE_MODE_MCP_LONG_POLL ? stripModeBDoorbellText(res.text) : res.text;
        if (!isTerminal && !(res.blocked && !res.jobId)) {
          replyText = `${replyText}\n${wakeReplyLine(wake, { jobId: res.jobId || "", wakeupMode: wakeupMode() })}`;
          if (wake.wakeMode === WAKE_MODE_TERMINAL_DOORBELL && /Doorbell \(zero-token background wakeup\):/.test(replyText)) {
            replyText += " wakeMode=terminal_doorbell";
          }
        }
        const strategySync = await syncStrategy();
        const content = [{ type: "text", text: replyText }];
        if (strategySync.status !== "unchanged") content.push({ type: "text", text: JSON.stringify({ strategySync }) });
        return {
          content,
          isError: Boolean(res.status === "failed"),
          _meta: { ...(res.deduplicated ? { jobId: res.jobId, deduplicated: true } : {}), wakeMode: wake.wakeMode, wakeupMode: wakeupMode() },
        };
      } catch (err) {
        return failureResult("A.stand error", err);
      }
    }
  );
}
