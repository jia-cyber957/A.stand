import { PLUGIN_VERSION } from "../constants.mjs";
import { sanitizeHandoffText } from "../gatekeeper.mjs";

/** Compact per-job performance & timing record written locally to `job-perf.jsonl`. */
export function summarizeJobPerf(job, pluginVersion = PLUGIN_VERSION) {
  const startedAt = Number(job.startedAt) || 0;
  const finishedAt = Number(job.finishedAt) || Date.now();
  const elapsedMs = startedAt > 0 ? Math.max(0, finishedAt - startedAt) : 0;
  const deltaOrNull = (ts) => (startedAt > 0 && Number.isFinite(ts) && ts >= startedAt ? ts - startedAt : null);

  let cmdCount = 0;
  let failedCmdCount = 0;
  let cmdDurationMs = 0;
  let thoughtCount = 0;
  let thoughtDurationMs = 0;
  let readSearchCount = 0;
  let editWriteCount = 0;
  for (const a of job.activities || []) {
    const kind = a?.kind || a?.type || "";
    const durSec = Number(a?.durationSec);
    if (kind === "cmd") {
      cmdCount++;
      if (a.status === "error" || (Number.isInteger(a.exitCode) && a.exitCode !== 0)) failedCmdCount++;
      if (Number.isFinite(durSec) && durSec > 0) cmdDurationMs += Math.round(durSec * 1000);
    } else if (kind === "thought") {
      thoughtCount++;
      if (Number.isFinite(durSec) && durSec > 0) thoughtDurationMs += Math.round(durSec * 1000);
    } else if (kind === "read" || kind === "search") {
      readSearchCount++;
    } else if (kind === "edit" || kind === "write") {
      editWriteCount++;
    }
  }

  return {
    pluginVersion: String(pluginVersion || PLUGIN_VERSION),
    jobId: job.jobId || "",
    role: job.role || "",
    slot: job.slot || "default",
    title: sanitizeHandoffText(job.title || "", 80),
    engine: job.engine || "",
    modelId: job.modelId || "",
    modelName: job.resolvedModel || job.modelDisplayName || job.engine || "",
    selectionMode: job.selectionMode || "ordered",
    requestedEffort: job.requestedEffort || "",
    appliedEffort: job.appliedEffort ?? job.requestedEffort ?? "",
    status: job.status || "unknown",
    elapsedMs,
    firstActivityMs: deltaOrNull(job.firstActivityAt),
    firstToolMs: deltaOrNull(job.firstToolAt),
    firstEditMs: deltaOrNull(job.firstEditAt),
    cmdCount,
    failedCmdCount,
    cmdDurationMs,
    thoughtCount,
    thoughtDurationMs,
    readSearchCount,
    editWriteCount,
    reused: Boolean(job.reused),
    resumedFromDisk: Boolean(job.resumedFromDisk),
    cacheReported: Boolean(job.cacheReported),
    hitRate: job.hitRate ?? null,
    contextPct: job.contextPct ?? null,
    ...(job.error ? { error: sanitizeHandoffText(job.error, 160) } : {}),
  };
}

export function createPerfMethods() {
  return {
    // Compact perf rollup for the console API (reads job-perf.jsonl written at job end).
    getPerfSummary(limit = 50) {
      const rows = typeof this.telemetry?.readJobPerf === "function"
        ? this.telemetry.readJobPerf(limit)
        : [];
      const byStatus = {};
      let elapsedMs = 0;
      let firstOutMs = 0;
      let firstOutCount = 0;
      let cmdCount = 0;
      let failedCmdCount = 0;
      for (const row of rows) {
        const status = String(row?.status || "unknown");
        byStatus[status] = (byStatus[status] || 0) + 1;
        if (Number.isFinite(Number(row?.elapsedMs))) elapsedMs += Number(row.elapsedMs);
        const firstVal = row?.firstOutputMs ?? row?.firstActivityMs;
        if (Number.isFinite(Number(firstVal))) {
          firstOutMs += Number(firstVal);
          firstOutCount += 1;
        }
        if (Number.isFinite(Number(row?.cmdCount))) cmdCount += Number(row.cmdCount);
        if (Number.isFinite(Number(row?.failedCmdCount))) failedCmdCount += Number(row.failedCmdCount);
      }
      const avgElapsed = rows.length ? Math.round(elapsedMs / rows.length) : 0;
      return {
        total: rows.length,
        totalJobs: rows.length,
        byStatus,
        avgElapsedMs: avgElapsed,
        avgDurationMs: rows.length ? avgElapsed : null,
        avgFirstOutputMs: firstOutCount ? Math.round(firstOutMs / firstOutCount) : null,
        cmdCount,
        failedCmdCount,
        recent: rows.slice(-10).reverse(),
      };
    },

    formatTelemetryFooter(meta) {
      const u = meta.usage;
      const cacheLabel = ["last-provider-step", "last-assistant-step"].includes(meta.usageScope) ? "cache (last step)" : "cache";
      const hitStr = u?.cacheReported
        ? `${u.hitRate}% (${u.cachedInputTokens.toLocaleString()} / ${u.totalInputTokens.toLocaleString()})`
        : "N/A (unreported)";
      const ctxStr = u?.contextPct != null ? ` | ctx ${u.contextPct}%` : "";
      const modeStr = meta.resumedFromDisk ? "resumed" : meta.reused ? "warm" : "new";
      const fbStr = meta.fallbackNote ? ` · ${meta.fallbackNote}` : "";
      const sidStr = meta.sessionId ? ` · sessionId=${meta.sessionId}` : "";
      return `[A.stand · ${meta.role}${meta.slot && meta.slot !== "default" ? `:${meta.slot}` : ""} · ${meta.resolvedModel} (${meta.engine}) · ${modeStr}${fbStr}${sidStr} · ${cacheLabel} ${hitStr}${ctxStr} · ${(meta.elapsedMs / 1000).toFixed(1)}s]`;
    },
  };
}
