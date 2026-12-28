/**
 * A.stand v2 — "实时任务" job metadata resolution.
 *
 * Resolves the engine avatar, channel/model route (with privacy masking) and the
 * upstream client of a job summary. Kept apart from the renderers so both the rail
 * and the pane share one source of truth.
 */

export function createJobMeta({ getState, findClient, normalizeClientIconKey, engineLabel, isMasked, maskText }) {
  const state = () => getState() || {};

  function isManualStop(job) {
    return job?.status === "interrupted" && (job.stopReason === "manual_stop" || job.error === "Stopped manually");
  }

  function resolveUpstream(job) {
    if (!job) return { label: "", iconKey: "generic" };
    const c = job.client && typeof job.client === "object" ? job.client : null;
    const matched = c?.clientId ? findClient(c.clientId) : null;
    const label = matched?.name || c?.clientLabel || job.upstreamClientLabel || "";
    const iconKey = normalizeClientIconKey(matched?.iconKey || c?.iconKey || label || "generic");
    return { label, iconKey };
  }

  function resolveJobEngine(job) {
    if (!job) return { id: "api", label: "CLI" };
    const id = String(job.engine || "").trim() || "api";
    const label = typeof engineLabel === "function" ? engineLabel(id) : id;
    return { id, label };
  }

  function resolveJobRoute(job) {
    const eng = resolveJobEngine(job);
    const rawModel = String(job?.modelDisplayName || job?.modelId || "").trim();
    let rawChannel = String(job?.channelName || "").trim();
    if (!rawChannel && job?.modelId) {
      const st = state();
      for (const ch of st.settings?.channels || []) {
        if (ch?.models?.some((m) => m.id === job.modelId)) {
          rawChannel = String(ch.name || "").trim();
          break;
        }
      }
      if (!rawChannel) {
        const m = (st.settings?.models || []).find((x) => x.id === job.modelId);
        if (m?.channelName) rawChannel = String(m.channelName).trim();
      }
    }
    if (!rawChannel && eng.label && eng.label !== rawModel) rawChannel = eng.label;
    const masked = typeof isMasked === "function" && isMasked();
    const channel = rawChannel ? (masked && typeof maskText === "function" ? maskText(rawChannel) : rawChannel) : "";
    const model = rawModel || eng.label || "";
    return { eng, channel: channel && channel !== model ? channel : "", model };
  }

  /**
   * WT-1 model-handoff contract: `fallbackChain` entries plus the flat
   * `previousEngine` / `previousModelName` fields. Returns `null` unless the job
   * really moved to a different engine, so no swap badge is ever fabricated.
   */
  function resolveEngineSwap(job) {
    const raw = Array.isArray(job?.fallbackChain) ? job.fallbackChain : [];
    const chain = raw.filter((entry) => entry && (entry.fromEngine || entry.toEngine || entry.fromModelName));
    const last = chain.length ? chain[chain.length - 1] : null;
    const fromEngine = String(last?.fromEngine || job?.previousEngine || "").trim();
    const toEngine = String(last?.toEngine || job?.engine || "").trim();
    if (!fromEngine || fromEngine === toEngine) return null;
    return {
      fromEngine,
      toEngine,
      fromModelName: String(last?.fromModelName || job?.previousModelName || "").trim(),
      toModelName: String(last?.toModelName || job?.modelDisplayName || job?.modelId || "").trim(),
      chain,
    };
  }

  return { isManualStop, resolveUpstream, resolveJobEngine, resolveJobRoute, resolveEngineSwap };
}
