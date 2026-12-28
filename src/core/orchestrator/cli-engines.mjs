import { probeOfficialAccount } from "../cli-profiles/probes/official-state.mjs";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findExtensibleCliDef } from "../cli-registry.mjs";
import {
  clearCliAccountCache,
  getCachedCliAccountInfo,
  hydrateCliModelsFromCache,
  parseJunieListModels,
  probeCliAccountInfo,
  readCliModelCacheAccountKey,
  resolveProfileDir,
  saveCliModelsCache,
  withoutLegacyDefaultModels,
} from "../cli-profiles.mjs";
export { hydrateCliModelsFromCache, saveCliModelsCache };
import { withAccountMeta } from "../cli-profiles/account-fields.mjs";
import { doubaoLocalAccount } from "../cli-profiles/doubao-local-evidence.mjs";
import { probeCodexConfig } from "../cli-profiles/probes/codex.mjs";
import { probeDshAccount } from "../cli-profiles/probes/dsh.mjs";
import { probeOpencodeConfig } from "../cli-profiles/probes/opencode.mjs";
import { hasQoderLocalAuth } from "../cli-profiles/probes/qoder.mjs";
import { hasAccountProbe } from "../cli-profiles/probes.mjs";
import { resolveCliPresetBinary } from "../paths.mjs";
import { UniversalAcpEngine } from "../../engines/universal-acp.mjs";
import { UniversalHeadlessEngine } from "../../engines/universal-headless.mjs";
import { safeKill } from "../../engines/base.mjs";
import { hasProcessLeases, ProcessBudgetError, processBudget } from "../../engines/acp-base/pool.mjs";
import { cachedProbeAccount, cachedProbeVersions, saveProbeAccount } from "./cli-probe-cache.mjs";
import {
  accountScopeKey,
  createAccountRotationProxy,
  enabledProfileIds,
} from "./cli-account-rotation.mjs";

const JUNIE_MODEL_CACHE_TTL_MS = 10 * 60_000;
const MODEL_PROBE_BACKOFF_MS = [5, 15, 30].map((minutes) => minutes * 60_000);
const MODEL_PROBE_MAX_CONCURRENCY = 2;
let junieModelDiscoveryCache = { ts: 0, models: [] };
const modelProbeStates = new WeakMap();
const modelProbeQueues = new WeakMap();

function modelProbeState(owner) {
  if (!modelProbeStates.has(owner)) modelProbeStates.set(owner, new Map());
  return modelProbeStates.get(owner);
}

function enqueueModelProbe(owner, run) {
  let q = modelProbeQueues.get(owner);
  if (!q) {
    q = { running: 0, pending: [] };
    modelProbeQueues.set(owner, q);
  }
  return new Promise((resolve, reject) => {
    const drain = () => {
      while (q.running < MODEL_PROBE_MAX_CONCURRENCY && q.pending.length > 0) {
        const next = q.pending.shift();
        q.running += 1;
        Promise.resolve()
          .then(next.run)
          .then(next.resolve, next.reject)
          .finally(() => {
            q.running = Math.max(0, q.running - 1);
            drain();
          });
      }
    };
    q.pending.push({ run, resolve, reject });
    // Defer off the active /api/state microtask so spawning heavy ACP CLIs never freezes the HTTP response.
    setImmediate(drain);
  });
}

// Pool A #53: no synthetic default ACP model. Discovery failure leaves the
// catalog empty (尚未选择模型) instead of fabricating `cli:<id>:default`.
// (withoutLegacyDefaultModels lives in cli-profiles.mjs, shared with the cache.)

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

/** Run `junie list-models` (fixed argv, no shell interpolation) and return its raw output. */
function runJunieModelList(bin, timeoutMs = 6_000) {
  return new Promise((resolve) => {
    if (!bin?.command) return resolve("");
    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const useShell = Boolean(bin.useShell) && process.platform === "win32";
    const command = useShell ? process.env.ComSpec || "cmd.exe" : bin.command;
    const args = ["list-models"];
    const execArgs = useShell ? ["/d", "/s", "/c", `"${[quote(bin.command), ...args.map(quote)].join(" ")}"`] : args;
    execFile(
      command,
      execArgs,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        shell: false,
        ...(useShell ? { windowsVerbatimArguments: true } : {}),
      },
      (err, stdout, stderr) => resolve(`${stdout || ""}\n${stderr || ""}`)
    );
  });
}

/**
 * Junie enumerates its real catalog before login, but ACP model discovery may fail or only expose
 * the pseudo-default. Fall back to the CLI's JSON catalog, cached briefly to keep the panel light.
 */
async function discoverJunieModels(descriptor, force) {
  const now = Date.now();
  if (!force && junieModelDiscoveryCache.ts && now - junieModelDiscoveryCache.ts < JUNIE_MODEL_CACHE_TTL_MS) {
    return junieModelDiscoveryCache.models;
  }
  const bin = resolveCliPresetBinary(descriptor || { command: "junie" });
  if (!bin) return [];
  const models = parseJunieListModels(await runJunieModelList(bin));
  if (models.length) junieModelDiscoveryCache = { ts: Date.now(), models };
  return models;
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
        const Engine = def.protocol === "headless" ? UniversalHeadlessEngine : UniversalAcpEngine;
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

      // Dashboard model discovery must never block the panel. Cache hits are synchronous;
      // misses probe in the background and emit a state refresh ONLY when the catalog actually changes.
      startCliModelProbe(engineId, engine, force = false, signature = "", version = "") {
        if (this.shuttingDown) return;
        if (!force && ["yellow", "red"].includes(processBudget.watermarkGuard?.level?.())) return;
        const base = engine.baseEngine || engine;
        const accountKey = readCliModelCacheAccountKey(this.store?.dataDir, engineId, engine);
        const states = modelProbeState(this);
        let state = states.get(engineId);
        const scopeChanged = Boolean(state && (state.base !== base || state.signature !== signature ||
          state.accountKey !== accountKey));
        if (!state || scopeChanged) {
          state = { base, signature, accountKey, outcome: "", attempts: 0, nextProbeAt: 0 };
          states.set(engineId, state);
        }
        const active = this.cliModelProbes.get(engineId);
        if (active) {
          if (state.active === active && (!force || state.forced)) return;
          if (state.waiting === active) return;
          state.waiting = active;
          void active.then(() => {
            if (states.get(engineId) !== state || this.shuttingDown) return;
            state.waiting = null;
            ops(this).startCliModelProbe(engineId, engine, true, signature, version);
          });
          return;
        }
        if (!force && Date.now() < state.nextProbeAt) return;
        if (force) state.attempts = 0;

        // Account switched on a shared engine: never keep the previous account's catalog alive
        // while the fresh discovery runs. The base marker records which account the catalog is for.
        if (base.__cliModelsCacheAccountKey !== undefined && base.__cliModelsCacheAccountKey !== accountKey) {
          base.latestModels = [];
          base.modelsFetchedAt = 0;
          if (engineId === "junie") base.junieCatalog = [];
        }
        base.__cliModelsCacheAccountKey = accountKey;

        // The ACP adapter replaces its catalog on success and returns the same array on failure.
        // Seed its fallback so an initial failure and a successful default-only reply stay distinct.
        const priorCatalog = base.junieCatalog || base.latestModels;
        if (base.latestModels?.length) base.latestModels = withoutLegacyDefaultModels(base.latestModels);
        const previous = base.latestModels;
        const previousCount = base.accountModelCount || 0;
        const modelIds = (models) => (models || []).map((m) => m?.id || "");
        const prevSig = JSON.stringify(modelIds(priorCatalog));
        const setOutcome = (outcome) => {
          state.attempts = state.outcome === outcome ? state.attempts + 1 : 1;
          state.outcome = outcome;
          const delay = MODEL_PROBE_BACKOFF_MS[Math.min(state.attempts - 1, MODEL_PROBE_BACKOFF_MS.length - 1)];
          state.nextProbeAt = outcome === "ready" ? Infinity : Date.now() + delay;
        };
        const probe = enqueueModelProbe(this, () => (this.shuttingDown ? null : engine.listModels(true)))
          .then(async (models) => {
            if (this.shuttingDown || states.get(engineId) !== state) return;
            const succeeded = Array.isArray(models) && models !== previous;
            let effective = withoutLegacyDefaultModels(Array.isArray(models) ? models : previous);
            const concrete = effective.filter((model) => model && !model.isDefault).length;
            setOutcome(succeeded ? (concrete ? "ready" : "empty") : "failed");
            // Junie can list its full catalog with `junie list-models` even when logged out, while ACP
            // discovery may yield only the default entry. Backfill from the CLI JSON in that case.
            if (engineId === "junie") {
              if (!concrete) {
                const discovered = await discoverJunieModels(engine.descriptor, force || scopeChanged);
                if (this.shuttingDown || states.get(engineId) !== state) return;
                if (discovered.length) effective = discovered;
              }
              base.accountModelCount = succeeded ? concrete : 0;
              base.junieCatalog = effective;
            }
            if (concrete > 0 || (engineId === "junie" && effective.some((m) => m && !m.isDefault))) {
              saveCliModelsCache(this.store?.dataDir, engineId, version, effective, accountKey);
            }
            const currentKey = readCliModelCacheAccountKey(this.store?.dataDir, engineId, engine);
            if (currentKey !== accountKey) {
              // The account switched while discovery was in flight; drop the stale catalog and
              // schedule a fresh probe for the new account instead of publishing it.
              if (base.__cliModelsCacheAccountKey === accountKey) {
                base.latestModels = [];
                base.modelsFetchedAt = 0;
                if (engineId === "junie") base.junieCatalog = [];
              }
              ops(this).startCliModelProbe(engineId, engine, true, signature, version);
              return;
            }
            const nextSig = JSON.stringify(modelIds(effective));
            if (nextSig !== prevSig || previousCount !== (base.accountModelCount || 0)) {
              ops(this).emitStateChange("cli_models_ready", { engineId, count: effective.length });
            }
          })
          .catch(() => setOutcome("failed"))
          .finally(() => this.cliModelProbes.delete(engineId));
        state.active = probe;
        state.forced = force;
        this.cliModelProbes.set(engineId, probe);
      },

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
        return model.name || model.modelName || model.engine || "";
      },
    },
    public: {
      invalidateCliCaches(engineId = "") {
        clearCliAccountCache(engineId);
        const states = modelProbeState(this);
        if (engineId) states.delete(engineId);
        else states.clear();
        for (const map of [this.cliAccountSnapshots, this.cliAccountProbes]) {
          for (const key of map.keys()) {
            if (!engineId || key.startsWith(`${engineId}::`)) map.delete(key);
          }
        }
        const refreshEngine = (id, engine, probe) => {
          const base = engine?.baseEngine || engine;
          if (!base) return;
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
