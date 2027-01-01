import { z } from "zod";

import {
  WAKE_MODE_MCP_LONG_POLL,
  normalizeWakeupMode,
  resolveBlockingWaitBudget,
  resolveWakeMode,
  stripModeBDoorbellText,
  wakeReplyLine,
} from "../../core/upstream/index.mjs";

// Keep the process pool ultra-compact on the MCP wire: the desktop dashboard keeps the full
// `quarantinedPids` list, the wire only needs the numeric count and the watermark level.
function compactProcessPool(pool) {
  if (!pool || typeof pool !== "object") return pool;
  const { quarantinedPids, ...rest } = pool;
  const watermark = rest.watermark;
  return {
    ...rest,
    ...(watermark && typeof watermark === "object"
      ? { watermark: { level: watermark.level, freePct: watermark.freePct, freeGb: watermark.freeGb } }
      : {}),
  };
}

// Bound history only on the MCP wire. The desktop, recovery and durable stores retain full records.
export function compactStatus({ sessions = [], receipts = [], telemetry = {}, ...live }) {
  const active = new Set((live.activeJobs || []).map(job => job.sessionId).filter(Boolean));
  const recent = sessions.slice(0, 5);
  for (const row of sessions.slice(5)) if (active.delete(row.sessionId)) recent.push(row);
  const totals = {};
  for (const key of ["totalTurns", "reportedTurns", "unreportedReviewTurns", "coverageTurns",
    "totalInputTokens", "totalCachedTokens", "totalFreshTokens", "totalOutputTokens",
    "totalRawTokens", "cumulativeHitRate", "lastHitRate", "latestContextPct"]) {
    if (Number.isFinite(telemetry[key]) || telemetry[key] === null) totals[key] = telemetry[key];
  }
  return {
    ...live,
    ...(live.processPool ? { processPool: compactProcessPool(live.processPool) } : {}),
    sessionCount: sessions.length,
    sessions: recent.map(({ sessionId, role, slot, engine, modelId, turns, updatedAt }) =>
      ({ sessionId, role, slot, engine, modelId, turns, updatedAt })),
    receiptCount: live.receiptCount ?? receipts.length,
    receipts: receipts.slice(0, 5).map(({ jobId, kind, createdAt }) => ({ jobId, kind, createdAt })),
    telemetry: totals,
  };
}

export function registerSessionTool(server, deps) {
  const { orchestrator, clientRegistry, clientContext, clientId, recordCall, syncStrategy, doctorOptions } = deps;

  server.registerTool(
    "agent_relay_session",
    {
      title: "Inspect settings/quotas or control persistent subagent sessions",
      description:
        "Read live A.stand settings (concurrency cap, check-in timers, priority queues and versioned strategy guidance, tiers, quotas and cooldowns) via action='status'. Diagnose daemon, client, queue, or engine readiness with action='doctor'. Wait for ACP background output without sending a new prompt via action='suspend_wait' with the exact jobId. Control a session (compact, fork, steer, interrupt, reset) or recover/ACK a durable handoff from disk via action='recover' / action='ack' (never restarts a stopped job, never consumes unread output). action='steer' supports Codex native mid-turn steer and non-Codex resumable soft_steer (gracefully interrupts the active turn and resumes the same sessionId, up to 3 rounds per job). Steering is attributed to this MCP client (steerSource='mcp' + steerClientName).",
      inputSchema: {
        action: z.enum(["status", "doctor", "recover", "ack", "compact", "fork", "steer", "interrupt", "reset", "suspend_wait"]),
        cwd: z.string().optional(),
        role: z.enum(["oracle", "hephaestus"]).optional(),
        slot: z.string().optional().default("default"),
        sessionId: z.string().optional(),
        jobId: z.string().optional().describe("Job ID for interrupt or suspend_wait, or the exact jobId for recover/ack."),
        jobIds: z.array(z.string()).max(10).optional().describe("Exact jobIds for recover/ack (multi-job handoff)."),
        conversationId: z
          .string()
          .optional()
          .describe("Optional thread id used to scope recover so it never borrows another thread's jobs."),
        kind: z
          .enum(["result_ack", "user_accept"])
          .optional()
          .describe("For action='ack': result_ack means the Lead read the result (NOT user acceptance); user_accept means the user approved it."),
        message: z.string().optional().describe("Steering message when action='steer'."),
      },
    },
    async (args, extra) => {
      recordCall("agent_relay_session", { action: args.action || "" });
      try {
        const ctx = clientContext();
        const currentMcpSessionId = ctx.mcpSessionId || deps.getMcpSessionId?.() || "";
        const scoped = {
          ...args,
          clientId,
          ...(currentMcpSessionId && { mcpSessionId: currentMcpSessionId }),
        };
        const base = args.action === "steer"
          ? { ...scoped, steerSource: "mcp", steerClientName: ctx.clientLabel || clientId }
          : scoped;
        const wake = deps.getWakeInfo?.() || resolveWakeMode({});
        const budget = deps.getWaitBudget?.() || resolveBlockingWaitBudget({ wakeMode: wake.wakeMode, toolTimeoutSec: wake.toolTimeoutSec });
        const wakeupMode = normalizeWakeupMode(deps.getWakeupMode?.() || "batch");
        const maxWaitMs = budget.maxWaitSec * 1000;
        let res;
        if (args.action === "doctor") {
          res = await orchestrator.sessionAction(base, doctorOptions?.() ?? { daemonInfo: { clientRegistry } });
        } else if (args.action === "suspend_wait" && typeof orchestrator.suspendWait === "function") {
          res = await orchestrator.suspendWait(base.jobId, clientId, { maxWaitMs, wakeMode: wake.wakeMode, signal: extra?.signal });
        } else if (args.action === "suspend_wait") {
          res = await orchestrator.sessionAction({ ...base, maxWaitMs, wakeMode: wake.wakeMode });
        } else {
          res = await orchestrator.sessionAction(base);
        }
        if (args.action === "status") {
          const strategySync = await syncStrategy();
          // Pool A #49: expose this session's effective adaptive wake mode (and a short
          // explanation) at the top level and inside limits, mirroring strategySync.wakeMode.
          const compacted = compactStatus(res);
          const activeJobs = Array.isArray(compacted.activeJobs)
            ? compacted.activeJobs.map((job) => ({
                ...job,
                ...(currentMcpSessionId ? { ownedByCurrentSession: job.mcpSessionId === currentMcpSessionId } : {}),
              }))
            : compacted.activeJobs;
          const wakeFields = {
            wakeMode: wake.wakeMode,
            wakeGuidance: wake.guidance,
            wakeupMode,
            wakeupModeLocked: wakeupMode === "batch",
            maxBlockingWaitSec: budget.maxWaitSec,
            defaultBlockingWaitSec: budget.defaultWaitSec,
            toolTimeoutSec: Number.isFinite(budget.toolTimeoutSec) ? budget.toolTimeoutSec : null,
          };
          const payload = {
            ...compacted,
            activeJobs,
            ...(currentMcpSessionId && { mcpSessionId: currentMcpSessionId }),
            ...wakeFields,
            limits: { ...(res.limits || {}), ...wakeFields },
            strategySync,
          };
          return { content: [{ type: "text", text: JSON.stringify(payload) }] };
        }
        let text = typeof res.text === "string" ? res.text : JSON.stringify(res, null, 2);
        if (args.action === "suspend_wait" && wake.wakeMode === WAKE_MODE_MCP_LONG_POLL && res?.ok !== false) {
          const pollLine = `[SUSPENDED_WAIT] Job ${res.jobId || args.jobId} is waiting for ACP background output. Stay in this turn and poll with agent_relay_poll(jobIds=["${res.jobId || args.jobId}"], wakeupMode="${wakeupMode}") until completion.`;
          text = `${pollLine}\n${wakeReplyLine(wake, { jobId: res.jobId || args.jobId || "", wakeupMode })}`;
        } else if (args.action === "suspend_wait" && wake.wakeMode === WAKE_MODE_MCP_LONG_POLL) {
          text = stripModeBDoorbellText(text) || `Job ${args.jobId || ""} cannot suspend_wait now.`;
        }
        const structured = ["recover", "ack", "doctor"].includes(args.action);
        return {
          content: [{ type: "text", text }],
          ...(structured && { structuredContent: res }),
          ...(args.action === "suspend_wait" && res.ok === false && { isError: true }),
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Session action error: ${err?.message || String(err)}` }],
          isError: true,
        };
      }
    }
  );
}
