import {
  checkUpdates,
  createCliUpgradeManager,
  getCachedCliUpdates,
  probeCliInstalledVersion,
  resolveCliUpgradeTargets,
  safeUpdateUrl,
} from "../../core/cli-install.mjs";
import { registerCliUpgradeManager } from "../../core/cli-install/upgrade-manager.mjs";
import { openExternalUrl } from "../../core/cli-login.mjs";
import { buildDoubaoVaultGuards } from "../../core/orchestrator/cli-engines.mjs";
import { detectEngines } from "../../core/paths.mjs";
import { parseBooleanFlag, readJsonBody, sendJson } from "../http-util.mjs";

const upgradeManagers = new WeakMap();

/**
 * Engine detection for the update surfaces. The real detector probes every installed CLI
 * (one subprocess per CLI), so tests inject a fixture through `ctx.detectEngines` instead of
 * depending on the CLIs that happen to be installed on the host.
 */
function engineDetector(ctx) {
  return typeof ctx?.detectEngines === "function" ? ctx.detectEngines : detectEngines;
}

function customEnginesOf(store) {
  return Array.isArray(store?.settings?.customCliEngines) ? store.settings.customCliEngines : [];
}

function runningJobIds(orchestrator, engineId) {
  let jobs;
  try {
    jobs = orchestrator?.jobs;
  } catch {
    return [];
  }
  if (!(jobs instanceof Map)) return [];
  return [...jobs.values()]
    .filter((job) => job?.status === "running" && job?.engine === engineId)
    .map((job) => job.jobId || job.id || "")
    .filter(Boolean);
}

/**
 * One background upgrade queue per daemon context. The route passes the live callbacks so the
 * manager can defer busy engines, release idle children and probe the real post-upgrade version.
 */
function upgradeManagerFor(ctx) {
  if (ctx.cliUpgradeManager) return ctx.cliUpgradeManager;
  if (upgradeManagers.has(ctx)) return upgradeManagers.get(ctx);
  const store = ctx.store;
  const orchestrator = ctx.orchestrator;
  const manager = createCliUpgradeManager({
    broadcast: ctx.broadcast,
    resolveTargets: ({ engineIds, all }) => {
      const customEngines = customEnginesOf(store);
      const dataDir = store?.dataDir || "";
      // Non-blocking detection keeps the HTTP start call immediate; cached versions feed the check.
      const detectedEngines = engineDetector(ctx)(false, dataDir, customEngines);
      return resolveCliUpgradeTargets({
        engineIds,
        all,
        detectedEngines,
        customEngines,
        dataDir,
        updateItems: getCachedCliUpdates(detectedEngines) || undefined,
      });
    },
    probeVersion: (target) => probeCliInstalledVersion({
      engineId: target.engineId,
      dataDir: store?.dataDir || "",
      customEngines: customEnginesOf(store),
    }),
    isEngineBusy: (engineId) => runningJobIds(orchestrator, engineId),
    releaseIdleProcesses: async (engineId) => {
      if (engineId !== "doubao" || !orchestrator) return { ok: true, closed: 0 };
      return buildDoubaoVaultGuards(orchestrator).closeIdleAcpChildren();
    },
  });
  upgradeManagers.set(ctx, manager);
  // Daemon shutdown drains every registered queue before the process exits.
  registerCliUpgradeManager(manager);
  return manager;
}

function upgradePayload(snapshot) {
  // Expose the snapshot both at the top level (simple status polling) and under named keys
  // (`upgrade` / `snapshot`) so the Wave-2 console and older callers can share one contract.
  return { ...snapshot, upgrade: snapshot, snapshot };
}

function readEngineIds(value) {
  if (!Array.isArray(value) || value.length > 64) return null;
  const ids = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    const id = entry.trim();
    if (!id || id.length > 128) return null;
    ids.push(id);
  }
  return ids;
}

/** Desktop/CLI update check, signed installer handoff status and release link opening. */
export async function handleUpdates(ctx, req, res, url, segments) {
  const { store, currentVersion, installKind, updater } = ctx;
  const [, resource, id] = segments;
  if (resource !== "updates") return false;

  if (id === "cli-upgrade") {
    const action = segments[3] || "";
    const manager = upgradeManagerFor(ctx);

    if (req.method === "POST" && !action) {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const value = body.value && typeof body.value === "object" ? body.value : {};
      const all = value.all === true;
      let engineIds = [];
      if (!all) {
        const requested = value.engineIds === undefined && typeof value.engineId === "string"
          ? [value.engineId]
          : value.engineIds;
        engineIds = readEngineIds(requested);
        if (!engineIds || !engineIds.length) {
          sendJson(res, 400, { ok: false, error: "engineIds (non-empty string array) or all=true is required" });
          return true;
        }
      }
      const result = await manager.start({ engineIds, all });
      const snapshot = result.snapshot || manager.getSnapshot();
      sendJson(res, result.ok ? 202 : result.busy ? 200 : 400, {
        ok: Boolean(result.ok),
        busy: Boolean(result.busy),
        error: result.error || "",
        ...upgradePayload(snapshot),
      });
      return true;
    }

    if (req.method === "GET" && action === "status") {
      const snapshot = manager.getSnapshot();
      sendJson(res, 200, { ok: true, ...upgradePayload(snapshot) });
      return true;
    }

    if (req.method === "POST" && action === "cancel") {
      const body = await readJsonBody(req);
      if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
      const engineId = body.value?.engineId;
      if (engineId !== undefined && typeof engineId !== "string") {
        sendJson(res, 400, { ok: false, error: "engineId must be a string" });
        return true;
      }
      const result = await manager.cancel({ engineId: typeof engineId === "string" ? engineId.trim() : "" });
      const snapshot = result.snapshot || manager.getSnapshot();
      sendJson(res, result.ok ? 200 : 409, {
        ok: Boolean(result.ok),
        cancelled: Boolean(result.cancelled),
        error: result.error || "",
        ...upgradePayload(snapshot),
      });
      return true;
    }

    sendJson(res, 405, { ok: false, error: "Unsupported cli-upgrade action" });
    return true;
  }

  if (req.method === "GET" && id === "check") {
    const customEngines = Array.isArray(store.settings?.customCliEngines) ? store.settings.customCliEngines : [];
    const detectedEngines = engineDetector(ctx)(false, store.dataDir, customEngines);
    const result = await checkUpdates({
      currentVersion,
      detectedEngines,
      force: parseBooleanFlag(url.searchParams.get("force")),
    });
    sendJson(res, 200, { ...result, installKind, canInstallUpdate: Boolean(updater), installation: updater?.status() });
    return true;
  }

  if (req.method === "GET" && id === "status") {
    sendJson(res, 200, { ok: true, installation: updater?.status() || { phase: "idle", percent: 0 } });
    return true;
  }

  if (req.method === "POST" && id === "install") {
    if (!updater) { sendJson(res, 409, { ok: false, error: "In-app updating requires a supported NSIS installation" }); return true; }
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    if (typeof body.value?.version !== "string") { sendJson(res, 400, { ok: false, error: "Release version is required" }); return true; }
    updater.start(body.value.version);
    sendJson(res, 202, { ok: true, installation: updater.status() });
    return true;
  }

  if (req.method === "POST" && id === "open") {
    const body = await readJsonBody(req);
    if (!body.ok) { sendJson(res, body.status, { ok: false, error: body.error }); return true; }
    const target = safeUpdateUrl(body.value?.url);
    if (!target) { sendJson(res, 400, { ok: false, error: "A valid HTTPS URL is required" }); return true; }
    const result = openExternalUrl(target);
    sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  return false;
}
