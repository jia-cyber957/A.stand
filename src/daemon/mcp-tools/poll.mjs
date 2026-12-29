import { z } from "zod";

import { makeHeartbeat } from "./shared.mjs";
import {
  normalizeWakeupMode,
  pollWakeGuidance,
  resolveWakeMode,
} from "../../core/upstream/index.mjs";
import { MAX_BLOCKING_WAIT_MS } from "../../core/orchestrator/admission.mjs";

const TERMINAL_POLL_STATUSES = new Set(["completed", "failed", "interrupted"]);

export function registerPollTool(server, deps) {
  const { orchestrator, recordCall, clientId } = deps;
  const wakeInfo = () => deps.getWakeInfo?.() || resolveWakeMode({});
  const strategyWakeupMode = () => deps.getWakeupMode?.() || "batch";

  server.registerTool(
    "agent_relay_poll",
    {
      title: "Inspect or wait on running subagent job(s) (non-interrupting)",
      description:
        "Inspect or wait on one running subagent (`jobId`) or multiple parallel subagents (`jobIds`) without interrupting them. Pass waitSec=0 & detail='full' for immediate non-blocking inspection, or omit waitSec to wait until completion or next check-in (capped at 120s). Adaptive wake (#49): multi-job polls follow the active strategy wakeupMode — 'batch' waits for all jobs (or an error/check-in), 'individual' returns as soon as any one job reaches a terminal state; pass wakeupMode explicitly to override per call. The reply always states the session wakeMode (terminal_doorbell vs mcp_long_poll).",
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
          .describe("0 for immediate inspection. Blocking waits are capped at 120 seconds."),
        detail: z.enum(["summary", "full"]).optional().default("summary"),
        wakeupMode: z
          .enum(["batch", "individual"])
          .optional()
          .describe("Multi-job wake strategy override: 'batch' = wait for all, 'individual' = return on first terminal job. Defaults to the active strategy's wakeupMode."),
      },
    },
    async ({ jobId, jobIds, waitSec, detail, wakeupMode }, extra) => {
      recordCall("agent_relay_poll", { count: Array.isArray(jobIds) ? jobIds.length : jobId ? 1 : 0 });
      const hb = makeHeartbeat(extra);
      const wake = wakeInfo();
      const effectiveWakeupMode = normalizeWakeupMode(wakeupMode || strategyWakeupMode());
      const ids = Array.isArray(jobIds) && jobIds.length > 0 ? [...new Set(jobIds.map((id) => String(id || "").trim()).filter(Boolean))] : null;

      let res;
      if (ids && ids.length > 1 && effectiveWakeupMode === "individual" && waitSec !== 0) {
        // Pool A #49 individual wake: return on the FIRST terminal job instead of batching.
        // Cheap waitSec=0 snapshots on a short tick; the final snapshot reuses pollMany so
        // section formatting and check-in semantics stay byte-identical to the batch path.
        const budgetMs = waitSec && waitSec > 0
          ? Math.min(waitSec * 1000, MAX_BLOCKING_WAIT_MS)
          : MAX_BLOCKING_WAIT_MS;
        const deadline = Date.now() + budgetMs;
        let tick = 0;
        for (;;) {
          let anyTerminal = false;
          for (const id of ids) {
            const one = await orchestrator.poll(id, { waitSec: 0, detail: "summary", onHeartbeat: hb, clientId });
            if (TERMINAL_POLL_STATUSES.has(one.status)) { anyTerminal = true; break; }
          }
          if (anyTerminal || Date.now() >= deadline) break;
          tick += 1;
          if (tick % 30 === 0) {
            try { hb(tick, `${ids.length} parallel jobs running (individual wake)`); } catch {}
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        res = await orchestrator.pollMany(ids, { waitSec: 0, detail, onHeartbeat: hb, clientId });
      } else {
        res =
          ids && ids.length > 0
            ? await orchestrator.pollMany(ids, { waitSec, detail, onHeartbeat: hb, clientId })
            : jobId
            ? await orchestrator.poll(jobId, { waitSec, detail, onHeartbeat: hb, clientId })
            : { status: "not_found", text: "Provide jobId or jobIds." };
      }
      const text = `${res.text}\n${pollWakeGuidance(wake, effectiveWakeupMode)}`;
      return {
        content: [{ type: "text", text }],
        isError: res.status === "failed" || res.status === "not_found",
        _meta: { wakeMode: wake.wakeMode, wakeupMode: effectiveWakeupMode },
      };
    }
  );
}
