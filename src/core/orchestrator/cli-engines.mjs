import { probeOfficialAccount } from "../cli-profiles/probes/official-state.mjs";
import { createCliModelProbe, modelProbeState } from "./cli-model-probes.mjs";
import { CLI_DEFAULT_MODELS_MAP } from "../constants.mjs";
import { getCliManifest } from "../cli-catalog/manifest.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExtensibleCliDef } from "../cli-registry.mjs";
import { executionCapabilities } from "../downstream/execution.mjs";
import {
  clearCliAccountCache,
  getCachedCliAccountInfo,
  hydrateCliModelsFromCache,
  probeCliAccountInfo,
  readCliModelCacheAccountKey,
  resolveProfileDir,
  supportsMultiAccountIsolation,
  saveCliModelsCache,
} from "../cli-profiles.mjs";
export { hydrateCliModelsFromCache, saveCliModelsCache };
import { withAccountMeta } from "../cli-profiles/account-fields.mjs";
import { doubaoLocalAccount } from "../cli-profiles/doubao-local-evidence.mjs";
import { probeCodexConfig } from "../cli-profiles/probes/codex.mjs";
import { probeDshAccount } from "../cli-profiles/probes/dsh.mjs";
import { probeOpencodeConfig } from "../cli-profiles/probes/opencode.mjs";
import { hasQoderLocalAuth } from "../cli-profiles/probes/qoder.mjs";
import { hasAccountProbe } from "../cli-profiles/probes.mjs";
import { detectEngines, resolveCliPresetBinary } from "../paths.mjs";
import { UniversalAcpEngine } from "../../engines/universal-acp.mjs";
import { UniversalHeadlessEngine } from "../../engines/universal-headless.mjs";
import { safeKill } from "../../engines/base.mjs";
import { hasProcessLeases, ProcessBudgetError } from "../../engines/acp-base/pool.mjs";
import { cachedProbeAccount, cachedProbeVersions, saveProbeAccount } from "./cli-probe-cache.mjs";
import {
  accountScopeKey,
  createAccountRotationProxy,
  enabledProfileIds,
} from "./cli-account-rotation.mjs";

// orchestrator -> Map(engineId -> { sig, base, proxy }). Kept off the orchestrator instance so the
// rotation layer needs no constructor change.
const rotationProxies = new WeakMap();

/** Wrap `base` with multi-account rotation, rebuilding it whenever the enabled profile set changes. */
function accountRotationEngine(orchestrator, engineId, base) {
  if (!base) return null;
  let perOrchestrator = rotationProxies.get(orchestrator);
  if (!perOrchestrator) rotationProxies.set(orchestrator, (perOrchestrator = new Map()));
  const sig = JSON.stringify(enabledProfileIds(orchestrator.store, engineId));
  const cached = perOrchestrator.get(engineId);
  if (cached?.sig === sig && cached.base === base) return cached.proxy;
  const proxy = createAccountRotationProxy(base, { engineId, store: orchestrator.store });
  perOrchestrator.set(engineId, { sig, base, proxy });
  return proxy;
}

/**
 * Kill every idle `doubao.exe acp serve` child A.stand holds and confirm it exited, so the shared
 * Doubao login directory is no longer pinned by us before a vault swap. A child with a live turn
 * or an in-flight request is never touched; it makes the whole operation report `{ ok: false }`.
 */
async function closeIdleAcpChildren(orchestrator, engineId) {
  const engines = [orchestrator.engines?.[engineId], orchestrator.extensibleEngines?.get(engineId)?.engine].filter(Boolean);
  let busy = 0;
  let unverified = 0;
  let closed = 0;
  for (const engine of engines) {
    const clients = engine.clients;
    if (!(clients instanceof Map)) continue;
    for (const [key, state] of [...clients]) {
      const inFlight = hasProcessLeases(state) || Boolean(state?.listeners?.size) ||
        [...(state?.sessions || [])].some((sid) => engine.busy?.has?.(sid));
      if (inFlight) {
        busy += 1;
        continue;
      }
      clients.delete(key);
      state.initialized = false;
      const result = await safeKill(state.proc);
      if (result?.exited) closed += 1;
      else unverified += 1;
    }
  }
  if (busy || unverified) return { ok: false, busy: busy + unverified, closed };
  return { ok: true, busy: 0, closed };
}

/**
 * Guards for `swapDoubaoAccountVault`. Exported so the HTTP layer can wire them without reaching
 * into the orchestrator's private operation table.
 */
export function buildDoubaoVaultGuards(orchestrator, engineId = "doubao") {
  return {
    hasRunningJobs: () =>
      Array.from(orchestrator?.jobs?.values() || [])
        .filter((job) => job?.status === "running" && job?.engine === engineId)
        .map((job) => job.jobId || job.id || ""),
    closeIdleAcpChildren: () => closeIdleAcpChildren(orchestrator, engineId),
  };
}

export function agyQuotaAvailable(orchestrator) {
  return orchestrator.quotaRegistry?.hasQuotaAccountEvidence("agy") === true;
}

export function cliAccountHints(orchestrator, engineId, profileId = "default") {
  if (engineId === "opencode") {
    const selected = orchestrator.store.settings.cliModelWhitelist?.opencode;
    return { freeSelected: Array.isArray(selected) && selected.some((id) =>
      /^cli:opencode:opencode\/[a-z0-9._-]+-free$/i.test(id)) };
  }
  if (engineId === "agy") return { agyQuotaAvailable: agyQuotaAvailable(orchestrator) };
  if (engineId === "doubao") return { dataDir: orchestrator.store.dataDir };
  if (engineId !== "junie" || profileId !== "default") return {};
  const engine = orchestrator.extensibleEngines?.get("junie")?.engine;
  return { dynamicModelCount: engine?.accountModelCount || 0 };
}

export function createCliEnginesMethods(ops) {
  return {
    private: {
      // Resolve any preset/custom CLI engine on demand; built-in engines keep their dedicated adapters.
      getEngine(engineId, isolated = false) {
        if (!engineId) return null;
        if (this.engines[engineId]) return accountRotationEngine(this, engineId, this.engines[engineId]);
        const def = findExtensibleCliDef(engineId, this.store.settings.customCliEngines || []);
        if (!def) return null;
        const sig = JSON.stringify([def.command, def.args, def.protocol, def.readOnlyMode, def.writeMode]);
        const cached = this.extensibleEngines.get(engineId);
        if (!isolated && cached?.sig === sig) return accountRotationEngine(this, engineId, cached.engine);
        const { protocol } = executionCapabilities(def);
        const Engine = protocol === "headless" ? UniversalHeadlessEngine : protocol === "acp" ? UniversalAcpEngine : null;
        if (!Engine) throw new Error(`Unsupported CLI protocol: ${protocol}`);
        const engine = new Engine(def, resolveCliPresetBinary);
        if (!isolated && cached) {
          if (hasProcessLeases(cached.engine) || cached.engine.connecting?.size || cached.engine.activeProcs?.size ||
              [...(cached.engine.clients?.values() || [])].some(hasProcessLeases)) {
            throw new ProcessBudgetError();
          }
          const ready = Promise.resolve(cached.engine.shutdown()).then((result) => {
            if (result?.verified === false) throw new Error("Previous CLI process exit could not be verified");
          });
          // getEngine is synchronous. Gate every operation on verified retirement of the old shell.
          for (const name of ["runTurn", "runReview", "listModels", "healthCheck", "shutdown", "releaseCwd"]) {
            if (typeof engine[name] !== "function") continue;
            const run = engine[name].bind(engine);
            engine[name] = async (...args) => { await ready; return run(...args); };
          }
          void ready.catch(() => {
            if (this.extensibleEngines.get(engineId)?.engine === engine) this.extensibleEngines.set(engineId, cached);
          });
        }
        if (isolated) {
          let operations = 0;
          for (const name of ["runTurn", "runReview", "healthCheck", "listModels"]) {
            if (typeof engine[name] !== "function") continue;
            const run = engine[name].bind(engine);
            engine[name] = async (...args) => {
              operations++;
              try { return await run(...args); }
              finally {
                if (--operations === 0) {
                  const stopped = await engine.shutdown();
                  if (stopped?.verified === false) throw Object.assign(new Error("Temporary CLI process exit could not be verified"), {
                    probeExitUnverified: true,
                  });
                }
              }
            };
          }
        }
        if (!isolated) this.extensibleEngines.set(engineId, { sig, engine });
        return accountRotationEngine(this, engineId, engine);
      },

      /** Enabled account ids for an engine; empty when the engine has no isolated-account support. */
      cliAccountProfileIds(engineId) {
        return enabledProfileIds(this.store, engineId);
      },

      accountScopeFor(engineId, profileId) {
        return accountScopeKey(engineId, profileId);
      },

      /**
       * Guards handed to `swapDoubaoAccountVault` so a Doubao account switch can refuse to run
       * while a Doubao job is active and release our own idle `doubao.exe acp serve` children first.
       */
      doubaoVaultGuards(engineId = "doubao") {
        return buildDoubaoVaultGuards(this, engineId);
      },

      startCliModelProbe: createCliModelProbe(ops),

      startCliAccountProbe(engineId, info, profileId, profileDir, hints) {
        const key = accountScopeKey(engineId, profileId);
        if (this.shuttingDown || this.cliAccountProbes.has(key)) return;
        const previous = this.cliAccountSnapshots.get(key);
        const signature = (account) => {
          const { checkedAt, cached, ...fields } = account || {};
          return JSON.stringify(fields);
        };
        const probe = probeCliAccountInfo(engineId, info, profileDir, hints)
          .then((account) => {
            if (this.shuttingDown || this.cliAccountProbes.get(key) !== probe) return;
            // Never downgrade a previously verified ready account on a transient probe error
            // or overwrite rich identity fields with a minimal local-file fallback.
            if (previous && (previous.loggedIn || previous.noAuthRequired) &&
                (account.status === "error" || (account.transientFallback && !account.username && !account.email))) {
              return;
            }
            this.cliAccountSnapshots.set(key, account);
            saveProbeAccount(this.store.dataDir, engineId, profileId, account);
            withAccountMeta(this.store.dataDir, engineId, profileId, account, { persist: true });
            if (signature(account) !== signature(previous)) {
              ops(this).emitStateChange("cli_account_ready", { engineId, profileId });
            }
          })
          .catch(() => {})
          .finally(() => {
            if (this.cliAccountProbes.get(key) === probe) this.cliAccountProbes.delete(key);
          });
        this.cliAccountProbes.set(key, probe);
      },

      getCliAccountSnapshot(engineId, info, profileId = "default", discover = false) {
        const mergeMeta = (account) => withAccountMeta(this.store.dataDir, engineId, profileId, account);
        if (!info.installed) return mergeMeta({ status: "not_installed", loggedIn: false });
        const hints = cliAccountHints(this, engineId, profileId);
        const local = probeOfficialAccount(engineId, hints);
        if (local) return mergeMeta(local);
        if (engineId === "doubao") return mergeMeta(doubaoLocalAccount({ dataDir: this.store.dataDir, profileId }));
        if (!hasAccountProbe(engineId)) {
          return mergeMeta({ status: info.loggedIn ? "ready" : "unknown", loggedIn: Boolean(info.loggedIn),
            noAuthRequired: info.noAuthRequired === true });
        }
        const profileDir = profileId === "default" ? "" : resolveProfileDir(this.store.dataDir, engineId, profileId);
        const current = engineId === "codex" ? probeCodexConfig(profileDir) :
          engineId === "deepseek-harness" ? probeDshAccount(profileDir) :
            engineId === "opencode" ? probeOpencodeConfig(profileDir, hints.freeSelected) : null;
        if (current) return mergeMeta({ ...current,
          ...(current.noAuthRequired && !current.loggedIn && { accountLabel: "无需登录" }),
          status: current.loggedIn || current.noAuthRequired ? "ready" :
          current.localConfigOnly ? "local_config" : "logged_out" });
        const qoderAuth = engineId === "qoder" || engineId === "qoder-cn";
        if (qoderAuth && !hasQoderLocalAuth(engineId, profileDir)) {
          return mergeMeta({ status: "logged_out", loggedIn: false });
        }
        const cached = getCachedCliAccountInfo(engineId, profileDir, hints);
        if (cached) return mergeMeta(cached);
        if (discover) ops(this).startCliAccountProbe(engineId, info, profileId, profileDir, hints);
        const previous = engineId === "junie" ? null : this.cliAccountSnapshots.get(accountScopeKey(engineId, profileId));
        return mergeMeta(previous || cachedProbeAccount(this.store.dataDir, engineId, profileId) || {
          ...(info.localConfigOnly ? { localConfigOnly: true } : {}),
          ...(info.noAuthRequired ? { noAuthRequired: true, accountLabel: "无需登录" } : {}),
          status: discover ? "probing" : qoderAuth || info.loggedIn || info.noAuthRequired ? "ready" : "unknown",
          loggedIn: qoderAuth || (profileId === "default" && Boolean(info.loggedIn)),
        });
      },
      readCodexConfiguredModel() {
        const def = (this.engines.codex?.latestModels || []).find((m) => m?.isDefault && m?.modelName);
        if (def?.modelName) return def.modelName;
        try {
          const tomlPath = path.join(os.homedir(), ".codex", "config.toml");
          if (!fs.existsSync(tomlPath)) return "";
          const raw = fs.readFileSync(tomlPath, "utf8");
          const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(raw);
          return m?.[1]?.trim() || "";
        } catch {
          return "";
        }
      },

      displayModelName(model) {
        if (!model) return "";
        if (model.engine === "codex" && !model.modelName) {
          const configured = ops(this).readCodexConfiguredModel();
          if (configured) return `${configured} (Codex CLI)`;
        }
        return model.displayName || model.name || model.modelName || model.engine || "";
      },
    },
    public: {
      async refreshCliModels(id) {
        const { dataDir, settings } = this.store;
        const custom = settings.customCliEngines || [];
        const def = getCliManifest(id) || findExtensibleCliDef(id, custom);
        if (!def) return { ok: false, status: "unknown_engine" };
        if (Object.hasOwn(CLI_DEFAULT_MODELS_MAP, id)) return { ok: true, status: "builtin" };
        if (def.protocol === "headless") return { ok: false, status: "unsupported" };
        const info = detectEngines(false, dataDir, custom, { engineId: id, cacheOnly: true })[id];
        if (!info?.installed || info.status === "node_too_old") return { ok: false, status: "unavailable" };
        const engine = def.builtin && this.engines?.[id] || ops(this).getEngine(id);
        const key = readCliModelCacheAccountKey(dataDir, id, engine);
        if (key === "__pending__") return { ok: false, status: "busy" };
        if (supportsMultiAccountIsolation(id)) {
          const profile = key.split(":")[0] || "default";
          if (!enabledProfileIds(this.store, id).includes(profile)) return { ok: false, status: "login_required" };
          const account = ops(this).getCliAccountSnapshot(id, info, profile);
          if (!account.loggedIn && !account.noAuthRequired) return { ok: false, status: "login_required" };
        }
        const cached = cachedProbeVersions(dataDir)[id];
        const version = info.version || (cached?.binaryPath === info.binaryPath && cached?.version) || "";
        hydrateCliModelsFromCache(dataDir, id, version, engine, key);
        return ops(this).startCliModelProbe(id, engine, true, "manual", version, true);
      },
      invalidateCliCaches(engineId = "") {
        clearCliAccountCache(engineId);
        const states = modelProbeState(this);
        if (engineId) states.delete(engineId);
        else for (const id of states.keys()) if (!this.cliModelProbes.has(id)) states.delete(id);
        for (const map of [this.cliAccountSnapshots, this.cliAccountProbes]) {
          for (const key of map.keys()) {
            if (!engineId || key.startsWith(`${engineId}::`)) map.delete(key);
          }
        }
        const refreshEngine = (id, engine, probe) => {
          const base = engine?.baseEngine || engine;
          if (!base || (!probe && this.cliModelProbes.has(id))) return;
          if (id === "junie") base.accountModelCount = 0;
          base.invalidateModelsCache?.();
          base.latestModels = [];
          base.modelsFetchedAt = 0;
          delete base.__cliModelsCacheAccountKey;
          if (id === "junie") base.junieCatalog = [];
          if (!probe || this.shuttingDown || typeof base.listModels !== "function") return;
          const version = cachedProbeVersions(this.store?.dataDir)?.[id]?.version || "";
          const key = readCliModelCacheAccountKey(this.store?.dataDir, id, engine);
          try { ops(this).startCliModelProbe(id, engine, true, `account:${key}`, version); } catch {}
        };
        if (engineId) {
          let engine = this.engines?.[engineId] || this.extensibleEngines?.get(engineId)?.engine || null;
          if (!engine) { try { engine = ops(this).getEngine(engineId); } catch {} }
          refreshEngine(engineId, engine, true);
          return;
        }
        for (const [id, engine] of Object.entries(this.engines || {})) refreshEngine(id, engine, false);
        for (const [id, entry] of this.extensibleEngines || new Map()) refreshEngine(id, entry?.engine, false);
      },
    },
  };
}
