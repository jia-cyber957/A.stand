import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { buildQueueQuotaView, createStrategySnapshot, normalizeLeadTier, QUOTA_RESET_TIMES } from "../core/orchestrator/strategy-sync.mjs";
import { normalizeWakeupMode, resolveWakeMode } from "../core/orchestrator/wake-mode.mjs";
import { PLUGIN_VERSION } from "../core/constants.mjs";
import { registerAskTool } from "./mcp-tools/ask.mjs";
import { registerExtensionsTool } from "./mcp-tools/extensions.mjs";
import { registerPluginsTool } from "./mcp-tools/plugins.mjs";
import { registerPollTool } from "./mcp-tools/poll.mjs";
import { registerPricingTool } from "./mcp-tools/pricing.mjs";
import { registerProvidersAndQueueTool } from "./mcp-tools/providers-and-queue.mjs";
import { registerSessionTool } from "./mcp-tools/session.mjs";

// The seven model-visible tool schemas are the single source of truth for every v2 transport
// (Streamable HTTP `/mcp` and the stdio bridge).
export const MODEL_VISIBLE_TOOLS = [
  "agent_relay_ask",
  "agent_relay_poll",
  "agent_relay_session",
  "agent_relay_providers_and_queue",
  "agent_relay_pricing",
  "agent_relay_extensions",
  "agent_relay_plugins",
];

/**
 * Strategy-sync keys that only refresh what the Lead sees (quota cache ticks, cooldown rows, the
 * revision echo). They are still sent in the delta but never bump the strategy version and never
 * raise [STRATEGY_CHANGED] (Pool A #45). Real availability is still enforced at dispatch time.
 */
export const DISPLAY_ONLY_SYNC_KEYS = new Set(["quotas", "cooldowns", "accountCooldowns", "revision"]);

/** True when a changed-key set contains any real strategy/tier/queue change that must gate. */
export function strategySyncBlocks(changedKeys = []) {
  return changedKeys.some((key) => !DISPLAY_ONLY_SYNC_KEYS.has(key));
}

/**
 * Build an McpServer bound to one authenticated upstream client slot.
 * Each HTTP/stdio-bridge session gets its own instance so client attribution never leaks.
 */
export function createRelayMcpServer({
  store,
  telemetry,
  orchestrator,
  clientRegistry,
  clientId,
  leadTier,
  transportKind = "http",
  doctorOptions,
  extensionRegistry = null,
  plugins = null,
  quotas = null,
  broadcast,
  onEvent,
  onToolCall,
} = {}) {
  if (!orchestrator) throw new Error("createRelayMcpServer requires an orchestrator");
  if (!clientRegistry) throw new Error("createRelayMcpServer requires a clientRegistry");

  // The factory instance is scoped to a single authenticated MCP transport session.
  const strategyStore = store || orchestrator.store;
  // Pool A #47: the authenticated upstream's lead strength is resolved per sync so an
  // outer-card/drawer toggle takes effect on the very next strategySync for this session.
  const resolveLeadTier = () => {
    try {
      const live = clientRegistry.getPublic?.(clientId)?.leadTier;
      if (live) return normalizeLeadTier(live);
    } catch {}
    return normalizeLeadTier(leadTier);
  };
  // Pool A #49: adaptive wake mode resolved live per call (host metadata + explicit
  // per-slot override + the global async-background switch), never cached at connect.
  const resolveWakeInfo = () => {
    try {
      const pub = clientRegistry.getPublic?.(clientId) || {};
      return resolveWakeMode({
        wakeMode: pub.wakeMode,
        brandKey: pub.iconKey,
        iconKey: pub.iconKey,
        detectedClientName: pub.detectedClientName,
        clientName: pub.clientName,
        label: pub.customName || pub.label,
        asyncBackgroundMode: strategyStore.settings.asyncBackgroundMode === true,
      });
    } catch {
      return resolveWakeMode({ asyncBackgroundMode: strategyStore.settings.asyncBackgroundMode === true });
    }
  };
  const resolveWakeupMode = () => {
    const settings = strategyStore.settings;
    const active = (settings.smartStrategies || []).find((s) => s.id === settings.activeStrategyId);
    return normalizeWakeupMode(active?.wakeupMode);
  };
  let delivered;
  let strategyVersion = 0;
  async function syncStrategy(gate, dispatch) {
    if (gate && !delivered && !gate.explicit) return dispatch?.() ?? null;
    let quotas, baseline, settings, quotaTargets;
    do {
      baseline = delivered;
      settings = strategyStore.settings;
      const read = buildQueueQuotaView(orchestrator);
      quotaTargets = orchestrator.queueQuotaTargets;
      quotas = await read;
      // An older quota read must not replace a snapshot delivered while it was pending.
    } while (baseline !== delivered || settings !== strategyStore.settings || quotaTargets !== orchestrator.queueQuotaTargets);
    const snapshot = createStrategySnapshot(strategyStore, quotas, { leadTier: resolveLeadTier(), wakeInfo: resolveWakeInfo() });
    const fingerprint = Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, JSON.stringify(value)]));
    fingerprint.quotas = JSON.stringify([quotas, quotas[QUOTA_RESET_TIMES]], (key, value) =>
      ["resetInSec", "nextResetInSec"].includes(key) ? undefined : value);
    const changed = Object.keys(snapshot).filter((key) => fingerprint[key] !== delivered?.[key]);
    // Pool A #45 base: pure display refreshes (quota cache ticks, cooldown rows, revision echo) are
    // still delivered in the delta, but they never bump the strategy version nor block dispatch.
    const strategyKeys = changed.filter((key) => !DISPLAY_ONLY_SYNC_KEYS.has(key));
    const strategyBlocks = strategySyncBlocks(changed);
    const stale = gate && gate.version < strategyVersion;
    // Display-only deltas stay undelivered here so the post-dispatch sync still hands them to the Lead.
    if (gate && !stale && !strategyBlocks) return dispatch?.() ?? null;
    const status = changed.length ? delivered ? "changed" : "full" : "unchanged";
    if (changed.length) delivered = fingerprint;
    if (strategyKeys.length) strategyVersion++;
    const delta = stale ? { status: "full", version: strategyVersion, ...snapshot } :
      { status, version: strategyVersion, ...Object.fromEntries(changed.map((key) => [key, snapshot[key]])) };
    // A delta may only carry the changed keys (e.g. tiers/quotas), but the Lead always needs the
    // strategy guidance that is currently in effect. Every changed sync and every
    // [STRATEGY_CHANGED] block therefore repeats the full activeStrategy, memo-friendly or not.
    if ((changed.length || gate) && snapshot.activeStrategy && !Object.hasOwn(delta, "activeStrategy")) {
      delta.activeStrategy = snapshot.activeStrategy;
    }
    if (!gate) return delta;
    return {
      blocked: true, status: "strategy_changed", strategySync: delta,
      text: "[STRATEGY_CHANGED] 策略/梯队/队列额度已更新，未派单。请按以下最新差量重新确认模型后再调用 agent_relay_ask：\n" + JSON.stringify(delta),
    };
  }

  const emit = (reason) => {
    try {
      onEvent?.(reason);
    } catch {}
  };

  // Resolved lazily on every call so display-name / icon edits apply to the very next turn.
  const clientContext = () => {
    const publicClient = clientRegistry.getPublic?.(clientId);
    if (!publicClient) return { clientId, clientLabel: "", iconKey: "generic" };
    return {
      clientId,
      clientLabel: publicClient.customName || publicClient.label || "",
      iconKey: publicClient.customIconKey || publicClient.iconKey || "generic",
    };
  };

  const recordCall = (toolName = "", meta = {}) => {
    try {
      clientRegistry.recordCall(clientId, transportKind);
    } catch {}
    try {
      const ctx = clientContext();
      onToolCall?.({
        clientId,
        clientLabel: ctx.clientLabel,
        transport: transportKind,
        toolName,
        ...meta,
      });
    } catch {}
  };

  const server = new McpServer(
    { name: "a-stand", version: PLUGIN_VERSION },
    { capabilities: { tools: {} } }
  );

  const deps = {
    store: strategyStore,
    orchestrator,
    clientRegistry,
    clientId,
    leadTier: resolveLeadTier(),
    getLeadTier: resolveLeadTier,
    getWakeInfo: resolveWakeInfo,
    getWakeupMode: resolveWakeupMode,
    wakeMode: resolveWakeInfo().wakeMode,
    transportKind,
    clientContext,
    recordCall,
    getStrategyVersion: () => strategyVersion,
    syncStrategy,
    doctorOptions,
    extensionRegistry,
    plugins,
    quotas,
    broadcast,
  };
  registerAskTool(server, deps);
  registerPollTool(server, deps);
  registerSessionTool(server, deps);
  registerProvidersAndQueueTool(server, deps);
  registerPricingTool(server, deps);
  registerExtensionsTool(server, deps);
  registerPluginsTool(server, deps);

  // The SDK fires this only when the client sends `notifications/initialized`.
  // http-server.mjs additionally records the handshake from the initialize body as a fallback,
  // so this hook must never erase richer info captured there (empty name/version is a no-op).
  server.server.oninitialized = () => {
    try {
      const info = server.server.getClientVersion?.();
      clientRegistry.recordHandshake(clientId, {
        name: info?.name || "",
        version: info?.version || "",
        transport: transportKind,
        clientName: info?.clientName || "", clientIcon: info?.clientIcon || "", clientIconPath: info?.clientIconPath || "",
        wakeMode: info?.wakeMode || "",
      });
      emit("client_connected");
    } catch {}
  };

  return server;
}
