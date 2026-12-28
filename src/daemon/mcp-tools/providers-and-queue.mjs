import { z } from "zod";

import { CLI_ENGINES_META } from "../../core/constants.mjs";
import {
  collectLiveModels,
  MODEL_ENABLE_GUIDANCE,
  projectModelSelection,
} from "../../core/store/models.mjs";
import { buildQueueQuotaView } from "../../core/orchestrator/strategy-sync.mjs";
import { assertNotLegacyDefaultModelId } from "../../core/store/model-refs.mjs";
import { failureResult, okResult } from "./shared.mjs";

const ROLES = ["oracle", "hephaestus"];
const modelIdsSchema = () => z.array(z.string()).max(64);
const tiersSchema = z.record(z.string(), z.enum(["T1", "T2", "T3", "T4"]));
const accountsSchema = z.record(z.string(), z.string());
const queueUpdate = z.object({
  role: z.enum(ROLES),
  modelIds: modelIdsSchema().optional(),
  queueTiers: tiersSchema.optional(),
  queueAccounts: accountsSchema.optional(),
});

function readQueueJson(value, schema, name) {
  if (value == null) return undefined;
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw new Error(`${name} must be valid JSON.`); }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new Error(`${name} has invalid entries: ${result.error.issues[0].message}`);
  return result.data;
}

function collectQueueUpdates(args) {
  // Pool A #53: MCP writes reject legacy `*-default` virtual ids explicitly
  // (queue entries, tier keys and account-pin keys alike) — never persist them.
  const rejectLegacy = (ids) => { for (const id of ids || []) assertNotLegacyDefaultModelId(String(id || "").trim()); };
  rejectLegacy(args.queueModelIds);
  rejectLegacy(Object.keys(readQueueJson(args.queueTiersJson, tiersSchema, "queueTiersJson") || {}));
  rejectLegacy(Object.keys(readQueueJson(args.queueAccountsJson, accountsSchema, "queueAccountsJson") || {}));
  for (const u of args.queueUpdates || []) {
    rejectLegacy(u?.modelIds);
    rejectLegacy(Object.keys(u?.queueTiers || {}));
    rejectLegacy(Object.keys(u?.queueAccounts || {}));
  }
  const updates = new Map();
  for (const update of args.queueUpdates || []) {
    if (!update) throw new Error("queueUpdates entries must include a role and queue fields.");
    updates.set(update.role, update);
  }
  if ([args.queueRole, args.queueModelIds, args.queueTiersJson, args.queueAccountsJson].some((value) => value != null)) {
    const role = args.queueRole ?? (updates.size === 1 ? updates.keys().next().value : undefined);
    if (!ROLES.includes(role)) throw new Error("queueRole must be oracle or hephaestus.");
    const nested = updates.get(role);
    updates.set(role, {
      modelIds: args.queueModelIds ?? nested?.modelIds,
      queueTiers: readQueueJson(args.queueTiersJson, tiersSchema, "queueTiersJson") ?? nested?.queueTiers,
      queueAccounts: readQueueJson(args.queueAccountsJson, accountsSchema, "queueAccountsJson") ?? nested?.queueAccounts,
    });
  }
  return Object.fromEntries([...updates].map(([role, update]) => [role, {
    ...(update.modelIds !== undefined && { queue: update.modelIds }),
    ...(update.queueTiers !== undefined && { queueTiers: update.queueTiers }),
    ...(update.queueAccounts !== undefined && { queueAccounts: update.queueAccounts }),
  }]));
}

function accountQuota(quotas, engineId, profileId) {
  const rows = (quotas?.items || []).filter((row) => row.engineId === engineId && row.profileId === profileId);
  if (rows.length>1) return {status:"separate",regions:rows.map(({region,status,windows,stale})=>({region,status,windows,stale}))};
  const [item]=rows;
  if (!item) return null;
  return {
    region: item.region,
    status: item.status,
    remainingPct: item.remainingPct,
    nextResetInSec: item.nextResetInSec,
    nextResetAt: item.nextResetAt,
    balanceText: item.balanceText,
    cached: item.cached,
    stale: item.stale,
    ...(item.message && { message: item.message }),
  };
}

async function buildView(orchestrator, store) {
  const dashboard = await Promise.resolve()
    .then(() => orchestrator.getDashboardState(false, false))
    .catch(() => null);
  const quotas = await buildQueueQuotaView(orchestrator, { includeAll: true }).catch(() => ({ items: [] }));

  const clis = [];
  for (const [engineId, info] of Object.entries(dashboard?.engines || {})) {
    if (!info?.installed) continue;
    const profiles = dashboard?.cliAccountProfiles?.[engineId] || [];
    const fallback = dashboard?.cliAccounts?.[engineId] || {};
    const accounts = (profiles.length || dashboard?.cliDefaultAccountUnbound?.[engineId]
      ? profiles : [{ id: "default", label: "默认账号", enabled: true, isDefault: true }])
      .map((profile) => ({
        profileId: profile.id,
        label: profile.label || profile.id,
        enabled: profile.enabled !== false,
        isDefault: Boolean(profile.isDefault || profile.id === "default"),
        loggedIn: Boolean(profile.loggedIn ?? (profile.id === "default" ? fallback.loggedIn : false)),
        status: profile.status || (profile.id === "default" ? fallback.status : "unknown") || "unknown",
        quota: accountQuota(quotas, engineId, profile.id),
      }));
    clis.push({
      engine: engineId,
      label: CLI_ENGINES_META[engineId]?.labelEn || CLI_ENGINES_META[engineId]?.labelZh || info.label || engineId,
      installed: true,
      loggedIn: accounts.some((account) => account.loggedIn),
      status: info.status || fallback.status || "unknown",
      version: info.version || "",
      accounts,
    });
  }

  // `models` is strictly the user's explicit selection. A CLI whose whitelist was never configured
  // still has legacy dispatch access, but those models are NOT disguised as checked: they are
  // returned separately as `legacyModels` (selected=false) together with the enable guidance.
  // API-channel models are never "legacy": the user configured them by hand.
  const projected = collectLiveModels(orchestrator, store).map((model) => {
    const selection = projectModelSelection(store, model);
    return {
      ...selection,
      // `models` must expose only the user's explicit check, never legacy availability.
      selected: selection.selected,
      ...(selection.whitelistConfigured || selection.mode === "api" ? {} : { enableGuidance: MODEL_ENABLE_GUIDANCE }),
    };
  });
  const enabledModels = projected.filter((model) => model.selected === true);
  const legacyModels = projected.filter((model) => model.mode === "cli" &&
    model.whitelistConfigured === false && model.available === true);
  const unconfiguredEngines = [...new Set(projected
    .filter((model) => model.mode === "cli" && model.whitelistConfigured === false)
    .map((model) => model.engine)
    .filter(Boolean))].sort();

  const queues = {};
  for (const role of ROLES) {
    const config = store.getRoleConfig(role);
    queues[role] = {
      selectionMode: config.selectionMode,
      modelIds: config.queueIds,
      queueTiers: config.queueTiers,
      queueAccounts: config.queueAccounts || {},
      queue: config.queue.map((model) => ({
        modelId: model.queueKey || model.id, baseModelId: model.id,
        displayName: model.displayName || model.name || model.id,
        engine: model.engine,
        tier: model.tier,
        accountProfileId: model.accountProfileId || "",
      })),
    };
  }

  return {
    ok: true,
    strategyRevision: store.settings.strategyRevision ?? 0,
    activeStrategyId: store.settings.activeStrategyId,
    clis,
    models: enabledModels,
    legacyModels,
    unconfiguredEngines,
    queues,
    guidance: MODEL_ENABLE_GUIDANCE,
  };
}

export function registerProvidersAndQueueTool(server, deps) {
  const { store, orchestrator, broadcast, recordCall } = deps;

  server.registerTool(
    "agent_relay_providers_and_queue",
    {
      title: "Inspect installed CLIs, accounts, live quota and the user's enabled models",
      description:
        "Read every installed CLI, its logged-in accounts and live quota, plus the models the user manually checked in A.stand (`models`, always `selected:true`). Models from a CLI whose whitelist was never configured are returned separately as `legacyModels` with `selected:false` plus `unconfiguredEngines` and the guidance to check them in the panel — they are never disguised as enabled. API-channel models are always explicit user configuration, so they are listed in `models` and never in `legacyModels`. `selected` means the same thing here and in `agent_relay_pricing`: the user explicitly checked the model. Use queueUpdates to reorder the oracle/hephaestus queue, tweak per-model tiers, or pin a specific account (profileId) per model. To add separate accounts for the same CLI model use each distinct key slot:<profileId>:<cn|en|->:<modelId> (region applies only to MCode; otherwise use -) as modelId and tier key. Writes are atomic and guarded by expectedStrategyRevision; a stale revision is rejected, so re-read and retry.",
      inputSchema: {
        queueUpdates: z.array(queueUpdate.nullable()).max(2).optional().describe("Optional legacy queue writes."),
        queueRole: z.string().optional().describe("Role for flat queue updates: oracle or hephaestus."),
        queueModelIds: modelIdsSchema().optional().describe("Full ordered queue. An empty array clears the queue."),
        queueTiersJson: z.string().optional().describe("JSON object mapping model IDs to T1, T2, T3 or T4."),
        queueAccountsJson: z.string().optional().describe("JSON object mapping model IDs to account profile IDs."),
        expectedStrategyRevision: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Required for conflict-safe writes: the strategyRevision returned by the last read."),
      },
    },
    async (args) => {
      try {
        const roles = collectQueueUpdates(args);
        const updates = Object.keys(roles).length;
        recordCall("agent_relay_providers_and_queue", { updates });
        if (updates) {
          store.updateTopSettings({ roles, expectedStrategyRevision: args.expectedStrategyRevision });
          broadcast?.("settings_updated");
        }
        return okResult(await buildView(orchestrator, store));
      } catch (error) {
        return failureResult("Providers/queue error", error);
      }
    }
  );
}
