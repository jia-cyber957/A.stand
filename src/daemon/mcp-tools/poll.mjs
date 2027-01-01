import { z } from "zod";

import { makeHeartbeat } from "./shared.mjs";
import {
  WAKE_MODE_MCP_LONG_POLL,
  normalizeWakeupMode,
  pollWakeGuidance,
  resolveWakeMode,
  stripModeBDoorbellText,
} from "../../core/upstream/index.mjs";

const TERMINAL_POLL_STATUSES = new Set(["completed", "failed", "interrupted"]);
const WAKEUP_LOCKED_NOTICE = '[WAKEUP_MODE_LOCKED] 当前用户策略已锁定 wakeupMode="batch"（成批统一），已忽略本次 wakeupMode="individual" 覆盖。';

function sleepTick(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

export function registerPollTool(server, deps) {
  const { orchestrator, recordCall, clientId } = deps;
  const wakeInfo = () => deps.getWakeInfo?.() || resolveWakeMode({});
  const strategyWakeupMode = () => deps.getWakeupMode?.() || "batch";
  const waitBudget = (wake) => {
    const live = deps.getWaitBudget?.();
    return {
      maxWaitSec: Number.isFinite(live?.maxWaitSec) ? live.maxWaitSec : (Number.isFinite(wake?.maxWaitSec) ? wake.maxWaitSec : 120),
      defaultWaitSec: Number.isFinite(live?.defaultWaitSec) ? live.defaultWaitSec : (Number.isFinite(wake?.defaultWaitSec) ? wake.defaultWaitSec : 120),
    };
  };

  server.registerTool(
    "agent_relay_poll",
    {
      title: "Inspect or wait on running subagent job(s) (non-interrupting)",
      description:
        "Inspect or wait on one running subagent (`jobId`) or multiple parallel subagents (`jobIds`) without interrupting them. Pass waitSec=0 & detail='full' for immediate non-blocking inspection, or omit waitSec to wait until completion or next check-in (dynamic cap 120s–800s depending on the host's MCP tool timeout capability; see status limits.maxBlockingWaitSec/defaultBlockingWaitSec). Adaptive wake (#49): multi-job polls follow the active strategy wakeupMode — 'batch' waits for all jobs (or an error/check-in), 'individual' returns as soon as any one job reaches a terminal state. When the active strategy wakeupMode is 'batch', the server locks batch mode and ignores per-call wakeupMode='individual' overrides. The reply always states the session wakeMode (terminal_doorbell vs mcp_long_poll).",
      inputSchema: {
        jobId: z.string().optional().describe("Single running jobId to poll."),
        jobIds: z
          .array(z.string())
          .min(1)
          .max(6)
          .optional()
          .describe("Multiple parallel jobIds to wait on together in one call."),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(1800)
          .optional()
          .describe("0 for immediate inspection. Blocking waits are capped by the session's dynamic maxBlockingWaitSec (120s default; up to 800s for long-timeout hosts)."),
        detail: z.enum(["summary", "full"]).optional().default("summary"),
        wakeupMode: z
          .enum(["batch", "individual"])
          .optional()
          .describe("Multi-job wake strategy override: 'batch' = wait for all, 'individual' = return on first terminal job. Defaults to the active strategy's wakeupMode. Ignored (server runs batch and marks wakeupModeOverrideIgnored) when the active strategy locks wakeupMode='batch'."),
      },
    },
    async ({ jobId, jobIds, waitSec, detail, wakeupMode }, extra) => {
      recordCall("agent_relay_poll", { count: Array.isArray(jobIds) ? jobIds.length : jobId ? 1 : 0 });
      const hb = makeHeartbeat(extra);
      const signal = extra?.signal;
      const wake = wakeInfo();
      const budget = waitBudget(wake);
      const maxWaitMs = budget.maxWaitSec * 1000;
      const strategyMode = normalizeWakeupMode(strategyWakeupMode());
      const batchLocked = strategyMode === "batch";
      const effectiveWakeupMode = batchLocked ? "batch" : normalizeWakeupMode(wakeupMode || strategyMode);
      const overrideIgnored = batchLocked && wakeupMode === "individual";
      const effectiveWaitSec = waitSec === 0
        ? 0
        : Number.isFinite(waitSec) && waitSec > 0
          ? Math.min(waitSec, budget.maxWaitSec)
          : budget.defaultWaitSec;
      const ids = Array.isArray(jobIds) && jobIds.length > 0 ? [...new Set(jobIds.map((id) => String(id || "").trim()).filter(Boolean))] : null;

      let res;
      if (ids && ids.length > 1 && effectiveWakeupMode === "individual" && waitSec !== 0) {
        // Pool A #49 individual wake: return on the FIRST terminal job instead of batching.
        // Abort stops only this local polling timer; the subagent job keeps running untouched.
        const budgetMs = effectiveWaitSec > 0 ? Math.min(effectiveWaitSec * 1000, budget.maxWaitSec * 1000) : budget.maxWaitSec * 1000;
        const deadline = Date.now() + budgetMs;
        let tick = 0;
        for (;;) {
          let anyTerminal = false;
          for (const id of ids) {
            if (signal?.aborted) break;
            const one = await orchestrator.poll(id, { waitSec: 0, detail: "summary", onHeartbeat: hb, clientId, maxWaitMs, wakeMode: wake.wakeMode });
            if (TERMINAL_POLL_STATUSES.has(one.status)) { anyTerminal = true; break; }
          }
          if (anyTerminal || signal?.aborted || Date.now() >= deadline) break;
          tick += 1;
          if (tick % 30 === 0) {
            try { hb(tick, `${ids.length} parallel jobs running (individual wake)`); } catch {}
          }
          await sleepTick(300, signal);
        }
        res = await orchestrator.pollMany(ids, { waitSec: 0, detail, onHeartbeat: hb, clientId, maxWaitMs, wakeMode: wake.wakeMode });
      } else {
        const pollOpts = { waitSec: effectiveWaitSec, detail, onHeartbeat: hb, clientId, maxWaitMs, wakeMode: wake.wakeMode };
        res =
          ids && ids.length > 0
            ? await orchestrator.pollMany(ids, pollOpts)
            : jobId
            ? await orchestrator.poll(jobId, pollOpts)
            : { status: "not_found", text: "Provide jobId or jobIds." };
      }
      const cleanText = wake.wakeMode === WAKE_MODE_MCP_LONG_POLL ? stripModeBDoorbellText(res.text) : res.text;
      const body = overrideIgnored ? `${WAKEUP_LOCKED_NOTICE}\n${cleanText}` : cleanText;
      const text = `${body}\n${pollWakeGuidance(wake, effectiveWakeupMode, { locked: batchLocked })}`;
      return {
        content: [{ type: "text", text }],
        isError: res.status === "failed" || res.status === "not_found",
        _meta: {
          wakeMode: wake.wakeMode,
          wakeupMode: effectiveWakeupMode,
          strategyWakeupMode: strategyMode,
          wakeupModeLocked: batchLocked,
          requestedWakeupMode: wakeupMode ?? null,
          wakeupModeOverrideIgnored: overrideIgnored,
          effectiveWaitSec,
          maxWaitSec: budget.maxWaitSec,
        },
      };
    }
  );
}
