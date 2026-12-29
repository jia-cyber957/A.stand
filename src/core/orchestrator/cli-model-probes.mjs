import { execFile } from "node:child_process";
import { launchForShell } from "../downstream/execution.mjs";
import { normalizeModelCatalog } from "../downstream/catalog.mjs";
import { buildProfileLaunchOverlay, parseJunieListModels, readCliModelCacheAccountKey, saveCliModelsCache } from "../cli-profiles.mjs";
import { profileDirFor, withProfileEnv } from "./cli-account-rotation.mjs";
import { resolveCliPresetBinary } from "../paths.mjs";
import { processBudget } from "../../engines/acp-base/pool.mjs";

const MODEL_PROBE_BACKOFF_MS = [5, 15, 30].map((minutes) => minutes * 60_000);
const MODEL_PROBE_MAX_CONCURRENCY = 2;
const modelProbeStates = new WeakMap();
const modelProbeQueues = new WeakMap();

export function modelProbeState(owner) {
  if (!modelProbeStates.has(owner)) modelProbeStates.set(owner, new Map());
  return modelProbeStates.get(owner);
}

function enqueueModelProbe(owner, state, run) {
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
    q.pending.push({ state, run, resolve, reject });
    // Defer off the active /api/state microtask so spawning heavy ACP CLIs never freezes the HTTP response.
    setImmediate(drain);
  });
}

/** Run `junie list-models` (fixed argv, no shell interpolation) and return its raw output. */
function runJunieModelList(bin, overlay) {
  return new Promise((resolve) => {
    if (!bin?.command) return resolve("");
    const launch = launchForShell(bin.command, ["list-models"], bin.useShell);
    execFile(
      launch.command,
      launch.args,
      {
        encoding: "utf8",
        env: { ...process.env, ...overlay.env },
        timeout: 6_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      },
      (err, stdout, stderr) => resolve(err ? "" : `${stdout || ""}\n${stderr || ""}`)
    );
  });
}

// Upgrade a queued background request in place. Keep FIFO order among manual requests.
function prioritize(owner, state) {
  const pending = modelProbeQueues.get(owner)?.pending;
  const index = pending?.findIndex(entry => entry.state === state) ?? -1;
  if (index < 0 || state.manual) return;
  state.manual = true;
  const [entry] = pending.splice(index, 1);
  const firstBackground = pending.findIndex(item => !item.state.manual);
  pending.splice(firstBackground < 0 ? pending.length : firstBackground, 0, entry);
}

function failureStatus(error) {
  if (error?.code === "PROCESS_BUDGET_BUSY") return "busy";
  return /timeout|timed out/i.test(error?.message) ? "timeout" : "failed";
}

async function queryModels(id, engine, overlay) {
  let models, failure;
  try {
    const list = engine.listAccountModels || engine.listModels;
    const query = () => list.call(engine, true, { freshOnly: true, launchOverlay: overlay });
    const rows = (engine.baseEngine || engine).supportsLaunchOverlay
      ? await query() : await withProfileEnv(() => overlay.env, query);
    models = normalizeModelCatalog(rows, id);
  } catch (error) {
    if (id !== "junie" || error?.probeExitUnverified) throw error;
    failure = error;
  }
  // The pre-login Junie catalog is not evidence of an authenticated account.
  const accountCount = models?.filter(model => !model.isDefault).length || 0;
  if (id === "junie" && !accountCount) {
    const bin = resolveCliPresetBinary(engine.descriptor || { command: "junie" });
    const fallback = parseJunieListModels(await runJunieModelList(bin, overlay));
    if (fallback.length) models = fallback;
    else if (failure) throw failure;
  }
  return { models, accountCount };
}

/** Background callers fire and forget. Manual callers wait for the same account-scoped result. */
export function createCliModelProbe(ops) {
  return function startCliModelProbe(id, engine, force = false, signature = "", version = "", manual = false) {
    if (this.shuttingDown) return { ok: false, status: "busy" };
    if (!force && ["yellow", "red"].includes(processBudget.watermarkGuard?.level?.())) return;
    const base = engine.baseEngine || engine;
    const dataDir = this.store?.dataDir;
    const accountKey = readCliModelCacheAccountKey(dataDir, id, engine);
    if (accountKey === "__pending__") return { ok: false, status: "busy" };
    const states = modelProbeState(this);
    const active = this.cliModelProbes.get(id);
    let state = states.get(id);
    const sameScope = state && state.base === base && state.accountKey === accountKey;
    if (active && sameScope && state.active === active) {
      if (manual) prioritize(this, state);
      return active;
    }
    if (!sameScope || state.signature !== signature) {
      state = { base, signature, accountKey, attempts: 0, nextProbeAt: 0 };
      states.set(id, state);
    }
    const stale = { ok: false, status: "superseded" };
    if (active) {
      // The account or executable changed. Never return the old account's reply to this caller.
      return active.then(() => states.get(id) === state
        ? ops(this).startCliModelProbe(id, engine, true, signature, version, manual) : stale);
    }
    if (!force && Date.now() < state.nextProbeAt) return;
    if (base.__cliModelsCacheAccountKey !== undefined && base.__cliModelsCacheAccountKey !== accountKey) {
      base.latestModels = [];
      base.modelsFetchedAt = 0;
      if (id === "junie") base.junieCatalog = [];
    }
    base.__cliModelsCacheAccountKey = accountKey;
    const current = () => !this.shuttingDown && states.get(id) === state &&
      readCliModelCacheAccountKey(dataDir, id, engine) === accountKey;
    const previous = (base.junieCatalog || base.latestModels || []).map(m => m.id);
    const probe = enqueueModelProbe(this, state, async () => {
      if (!current()) return stale;
      const dir = profileDirFor(this.store, id, accountKey.split(":")[0]);
      const { models, accountCount } = await queryModels(id, engine, buildProfileLaunchOverlay(id, dir));
      if (!current()) return stale;
      if (id === "junie") base.accountModelCount = accountCount;
      if (!models.length) return { ok: false, status: "empty" };
      if (id === "junie") base.junieCatalog = models;
      base.latestModels = models;
      base.modelsFetchedAt = Date.now();
      saveCliModelsCache(dataDir, id, version, models, accountKey);
      const same = models.length === previous.length && models.every((m, i) => m.id === previous[i]);
      return { ok: true, status: same ? "unchanged" : "updated", count: models.length };
    }).catch(error => ({ ok: false, status: failureStatus(error) })).then(result => {
      const outcome = result.ok ? "ready" : result.status;
      state.attempts = !force && state.outcome === outcome ? state.attempts + 1 : 1;
      state.outcome = outcome;
      const delay = MODEL_PROBE_BACKOFF_MS[Math.min(state.attempts - 1, MODEL_PROBE_BACKOFF_MS.length - 1)];
      state.nextProbeAt = result.ok ? Infinity : Date.now() + delay;
      this.cliModelProbes.delete(id);
      state.active = null;
      state.manual = false;
      if (!this.shuttingDown) ops(this).emitStateChange("cli_models_ready", { engineId: id, status: result.status, count: result.count });
      return result;
    });
    state.active = probe;
    this.cliModelProbes.set(id, probe);
    if (manual) prioritize(this, state);
    return probe;
  };
}
