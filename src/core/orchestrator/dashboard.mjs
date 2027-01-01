import { normalizeModelCatalog } from "../downstream/catalog.mjs";
import { API_PROVIDERS, CLI_DEFAULT_MODELS_MAP } from "../constants.mjs";
import { EXTENSIBLE_CLI_PRESETS } from "../cli-registry.mjs";
import { getAllCliInstalls } from "../cli-install.mjs";
import { probeDshAccount } from "../cli-profiles/probes/dsh.mjs";
import { supportsMultiAccountIsolation } from "../cli-profiles.mjs";
import { detectEngines, readDshConfigModels } from "../paths.mjs";
import { maskSecret } from "../store.mjs";
import { agyQuotaAvailable, hydrateCliModelsFromCache, saveCliModelsCache } from "./cli-engines.mjs";
import { projectCodexRateLimits, readTrackedCodexRateLimits } from "../quotas/codex-snapshot.mjs";
import { getCliUiMetadata } from "../cli-catalog/manifest.mjs";
import { projectAccountRotations, resolveLegacyCooldownProfileIds } from "./cli-account-rotation.mjs";
import { cachedProbeVersions, saveProbeVersions } from "./cli-probe-cache.mjs";
import { recommendMaxConcurrency } from "../system-budget.mjs";
import { processBudget } from "../../engines/acp-base/pool.mjs";

export function createDashboardMethods(ops) {
  return {
    getTraySummary() {
      const jobs = ops(this).runningJobs();
      return {
        settings: { enabled: this.store.settings.enabled, lang: this.store.settings.lang },
        activeCount: jobs.length,
        activeJobs: jobs.slice(0, 3).map(job => ({ jobId: job.jobId, role: job.role,
          title: String(job.title || '').slice(0, 200), engine: job.engine,
          elapsedSec: Math.max(0, (Date.now() - job.startedAt) / 1000) })),
      };
    },
    async getDashboardState(forceDetect = false, fetchRateLimits = false, recentJobsLimit, { light = false } = {}) {
      const customCliEngines = this.store.settings.customCliEngines || [];
      if (forceDetect) this.invalidateCliCaches();
      const detected = detectEngines(forceDetect, this.store.dataDir, customCliEngines, {
        nonBlocking: true,
        cacheOnly: !forceDetect,
        agyQuotaAvailable: agyQuotaAvailable(this),
        onVersionsReady: () => {
          saveProbeVersions(this.store.dataDir, detected);
          if (!this.shuttingDown) ops(this).emitStateChange("cli_versions_ready", {});
        },
      });
      const engines = Object.fromEntries(Object.entries(detected).map(([id, info]) => [id, { ...info }]));
      const versions = cachedProbeVersions(this.store.dataDir);
      for (const [id, info] of Object.entries(engines)) {
        if (!info.version && versions[id]?.binaryPath === info.binaryPath) info.version = versions[id].version;
      }
      const dshEngine = this.engines["deepseek-harness"];
      for (const id of ["codex", "deepseek-harness"]) {
        hydrateCliModelsFromCache(this.store.dataDir, id, engines[id]?.version || "", this.engines[id]);
      }
      const dshReady = engines["deepseek-harness"]?.status === "ready" &&
        this.store.isDefaultAccountUnbound?.("deepseek-harness") !== true &&
        probeDshAccount("").loggedIn === true;
      const dshSyncEnabled = dshReady && (forceDetect || fetchRateLimits);
      if (engines.codex?.status === "ready" && fetchRateLimits &&
          this.store.isDefaultAccountUnbound?.("codex") !== true) {
        await Promise.allSettled([
          readTrackedCodexRateLimits(this.engines.codex, { force: true, officialAccount: true }),
          this.engines.codex.listModels(false),
          ...(dshSyncEnabled ? [dshEngine.listAccountModels(forceDetect)] : []),
        ]);
      } else if (dshSyncEnabled) {
        await Promise.allSettled([dshEngine.listAccountModels(forceDetect)]);
      }
      if (forceDetect || fetchRateLimits) {
        for (const id of ["codex", "deepseek-harness"]) {
          saveCliModelsCache(this.store.dataDir, id, engines[id]?.version || "", this.engines[id].latestModels);
        }
      }

      const codexModelName = engines.codex?.detectedModel || "gpt-5-codex";
      const liveCodex = normalizeModelCatalog(this.engines.codex.latestModels, "codex");
      const codexModels = liveCodex.length ? liveCodex : [{
        id: `cli:codex:${codexModelName}`, modelName: codexModelName, displayName: codexModelName,
        description: "", isDefault: true, engine: "codex",
      }];

      const dshChannelMap = new Map();
      const dshModels = [];
      const seenDshModelIds = new Set();
      // Account models discovered live via ACP first, then static ~/.dsh/ config models.
      const dshSources = [...(dshEngine.latestModels || []), ...readDshConfigModels()];
      for (const rawModel of dshSources) {
        if (!rawModel || typeof rawModel !== "object") continue;
        const { apiKey, ...model } = rawModel;
        if (!model.id || seenDshModelIds.has(model.id)) continue;
        seenDshModelIds.add(model.id);
        const providerId = model.providerId || "dsh";
        const isAccount = model.authType === "account" || providerId === "deepseek-account";
        let channel = dshChannelMap.get(providerId);
        if (!channel) {
          channel = {
            id: `dsh:${providerId}`,
            name:
              (isAccount ? model.channelName : "") ||
              API_PROVIDERS.find((p) => p.id === providerId)?.nameEn ||
              model.channelName ||
              providerId,
            providerId,
            baseUrl: model.baseUrl || "",
            source: "dsh",
            readOnly: true,
            authType: isAccount ? "account" : undefined,
            hasApiKey: isAccount ? true : Boolean(apiKey),
            maskedApiKey: isAccount ? "" : maskSecret(apiKey),
            models: [],
          };
          dshChannelMap.set(providerId, channel);
        }
        channel.models.push({ id: model.id, modelName: model.modelName, name: model.displayName || model.name });
        dshModels.push({
          ...model,
          channelId: channel.id,
          channelName: channel.name,
          hasApiKey: isAccount ? true : Boolean(apiKey),
          maskedApiKey: isAccount ? "" : maskSecret(apiKey),
        });
      }
      const settings = this.store.getPublicState();
      const cliSubModels = {
        codex: codexModels,
        ...CLI_DEFAULT_MODELS_MAP,
      };
      const cliAccounts = {};
      const cliAccountProfiles = {};
      const cliDefaultAccountUnbound = {};
      for (const [id, info] of Object.entries(engines)) {
        const isolated = supportsMultiAccountIsolation(id);
        const roster = isolated ? this.store.getCliAccountProfiles(id) : null;
        const unbound = isolated && this.store.isDefaultAccountUnbound?.(id) === true;
        const defaultDisabled = unbound || (isolated && !roster.some((p) => p.id === "default" && p.enabled !== false));
        const unavailable = { loggedIn: false, noAuthRequired: false, status: "logged_out" };
        const discover = forceDetect || fetchRateLimits;
        const account = defaultDisabled ? unavailable : ops(this).getCliAccountSnapshot(id, info, "default", discover);
        cliAccounts[id] = account;
        const slots = isolated ? roster.map((profile) => ({
          ...profile,
          ...(profile.enabled === false ? unavailable : profile.id === "default" ? account :
            ops(this).getCliAccountSnapshot(id, info, profile.id, discover)),
        })) : [account];
        if (isolated) {
          cliDefaultAccountUnbound[id] = unbound;
          cliAccountProfiles[id] = slots;
        }
        if (info.installed) {
          info.loggedIn = slots.some((slot) => slot.loggedIn === true);
          info.noAuthRequired = slots.some((slot) => slot.noAuthRequired === true);
          // Account availability and the historical model catalog remain independent.
          if (info.status !== "node_too_old") info.status = info.loggedIn || info.noAuthRequired
            ? "ready"
            : slots.some((slot) => slot.localConfigOnly) ? "local_config"
              : slots.some((slot) => ["unknown", "probing"].includes(slot.status)) ? "unknown" : "unauthenticated";
          if (info.protocol === "acp") {
            const engine = ops(this).getEngine(id);
            if (engine?.listModels) {
              hydrateCliModelsFromCache(this.store?.dataDir, id, info.version || "", engine);
              const catalog = (engine.baseEngine || engine).junieCatalog || engine.latestModels;
              if (catalog?.length) cliSubModels[id] = normalizeModelCatalog(catalog, id);
              const signature = JSON.stringify([
                info.binaryPath, info.version, info.status, account.accountFingerprint,
              ]);
              if (discover && (!isolated || info.loggedIn || info.noAuthRequired))
                ops(this).startCliModelProbe(id, engine, true, signature, info.version || "");
            }
          }
        }
      }
      const cliEnginesMeta = Object.fromEntries(Object.entries(engines).map(([id, info]) =>
        [id, { ...info, ...getCliUiMetadata(id) }]));
      this.doctorCliDetection = new Map(Object.entries(engines).map(([id, { binaryPath, command, status }]) =>
        [id, { binaryPath, command, status }]));

      const recentJobs = light ? undefined : await ops(this).recentJobs(30, recentJobsLimit);
      // Light snapshots only ship extension counts, so never build the full list there.
      const registry = this.extensionRegistry;
      let extensions;
      if (!light) {
        extensions = registry?.getPublicState?.() || { version: 1, items: [], counts: {} };
      } else {
        const summary = registry?.getPublicSummary?.();
        if (summary) extensions = summary;
        else {
          const full = registry?.getPublicState?.();
          extensions = full ? { version: full.version, counts: full.counts } : { version: 1, counts: {} };
        }
      }
      const runningList = ops(this).runningJobs?.() || [];
      const queueSummary = typeof ops(this).buildQueueSummary === "function"
        ? ops(this).buildQueueSummary()
        : {
          freeSlots: Math.max(0, (settings.maxConcurrency || 3) - runningList.length - (this.pendingAdmissions?.size || 0)),
          runningCount: runningList.length,
          queuedCount: 0,
          queueLimit: 20,
          callerOccupancy: [],
        };
      return {
        settings,
        ...queueSummary,
        limits: {
          freeSlots: queueSummary.freeSlots,
          defaultEntryConcurrency: this.store.settings.defaultEntryConcurrency ?? 2,
          queuedCount: queueSummary.queuedCount,
          queueLimit: queueSummary.queueLimit,
        },
        hardwareConcurrency: recommendMaxConcurrency(),
        processPool: processBudget.getStats(),
        channels: settings.channels,
        engines,
        codexRateLimits: projectCodexRateLimits(this.engines.codex),
        codexModels,
        dshModels,
        dshModelsSynced: dshEngine.modelsFetchedAt > 0,
        dshChannels: [...dshChannelMap.values()],
        cliEnginePresets: EXTENSIBLE_CLI_PRESETS,
        customCliEngines,
        cliEnginesMeta,
        cliSubModels,
        cliModelProbing: [...this.cliModelProbes.keys()],
        cliModelWhitelist: this.store.getCliModelWhitelist(),
        cliAccountProfiles,
        cliDefaultAccountUnbound,
        cliAccounts,
        cliInstalls: getAllCliInstalls(),
        cooldowns: this.store.getAllActiveCooldowns(),
        // Pool A #38/#41: per-account rows (never hides a non-current Codex/profile bucket).
        // Legacy Codex home-path buckets gain a host-resolved safe profileId only on an
        // exact, unambiguous profile match (storage keys untouched, scope kept for exact clear).
        accountCooldowns: resolveLegacyCooldownProfileIds(this.store, this.store.listAccountCooldowns()),
        // #41: actual same-model relay evidence (persistent sticky account), safely projected.
        accountRotations: projectAccountRotations(this.store),
        ...(!light && { sessions: this.store.listSessions() }),
        ...(!light && { telemetry: this.telemetry.getSummary(30) }),
        activeJobs: (typeof ops(this).activeQueueJobs === "function" ? ops(this).activeQueueJobs() : runningList).map((j) => ({
          ...ops(this).summarizeJob(j),
          status: j.status,
          queuedAt: j.queuedAt ?? null,
          queuePosition: j.status === "queued" ? (j.queuePosition || null) : null,
          sessionId: j.sessionId || "",
          checkpointPath: ops(this).checkpointPath(j.jobId),
          stallAlert: j.stallAlert || null,
        })),
        ...(!light && { recentJobs }),
        interruptedJobs: ops(this).interruptedJobs(),
        ...(!light && { receipts: this.store.listReceipts().slice(0, 50) }),
        extensions,
      };
    },
  };
}
