import { normalizeModelCatalog, readModelCatalog } from "../../core/downstream/catalog.mjs";
import { buildAcpEnv } from "./env.mjs";
import { collectAcpModelOptions } from "./options.mjs";
import { connectAcpClient } from "./client.mjs";
import { closeAcpClient } from "../acp-base/lifecycle.mjs";

const MODELS_TTL_MS = 300_000, MODELS_EMPTY_RETRY_MS = 15_000, MODELS_TIMEOUT_MS = 25_000, HEALTH_TIMEOUT_MS = 15_000;

function isolatedProbe(engine, deferrableProbe) {
  return { ...engine, probeOnly: true, deferrableProbe, clients: new Map(), sessions: new Map() };
}

function stopProbe(state) {
  state.inUse = 0;
  return closeAcpClient(state, { force: true });
}

/**
 * Discover the CLI's real model catalog through a throwaway `session/new`.
 * Uses a separate, short-lived transport; never borrows or populates the work pool.
 */
export function listAcpModels(engine, force = false, options) {
  const hasConcrete = engine.latestModels.some((m) => m && !m.isDefault);
  const ttl = hasConcrete ? MODELS_TTL_MS : MODELS_EMPTY_RETRY_MS;
  if (!force && engine.modelsFetchedAt > 0 && Date.now() - engine.modelsFetchedAt < ttl) return engine.latestModels;
  return readModelCatalog(engine, async () => {
    const probe = isolatedProbe(engine, !force);
    const controller = new AbortController();
    let timer, connecting;
    // Pool A #53: no synthetic `cli:<id>:default` fallback. An engine with no
    // discovered models simply has an empty catalog (UI shows 尚未选择模型).
    try {
      const overlay = options?.launchOverlay;
      const env = { ...await buildAcpEnv(engine.id), ...overlay?.env };
      connecting = connectAcpClient(probe, { cwdKey: "probe", poolKey: "probe", normalizedCwd: process.cwd(),
        env, extraArgs: overlay?.extraArgs || [], fingerprint: "", signal: controller.signal });
      const state = await Promise.race([
        connecting,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`[${engine.id}] model discovery timed out`));
          }, MODELS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      if (!state) throw new Error(`[${engine.id}] model discovery timed out`);
      state.lastConfigOptions = null;
      const created = await state.request("session/new", { cwd: state.cwd || process.cwd(), mcpServers: [] }, MODELS_TIMEOUT_MS);
      let rawModels = collectAcpModelOptions(created);
      if (!rawModels.length) {
        if (!Array.isArray(state.lastConfigOptions)) {
          await new Promise((r) => setTimeout(r, 350));
        }
        if (Array.isArray(state.lastConfigOptions)) {
          rawModels = collectAcpModelOptions(state.lastConfigOptions);
        }
      }
      const discovered = rawModels
        .filter((model) => model?.value && String(model.value).trim() !== "default")
        .map((model) => ({
          id: `cli:${engine.id}:${model.value}`, modelName: model.value,
          displayName: model.name || model.value, displayNameZh: model.name || model.value,
          ...(model.description ? { description: model.description } : {}),
          isDefault: Boolean(model.isDefault || model.default), engine: engine.id,
        }));
      return normalizeModelCatalog(discovered, engine.id);
    } finally {
      clearTimeout(timer);
      controller.abort();
      const stops = await Promise.all([...probe.clients.values()].map(stopProbe));
      await connecting?.catch(() => {});
      if (stops.some((result) => !result.verified)) throw Object.assign(new Error("Model probe process exit could not be verified"), {
        probeExitUnverified: true,
      });
    }
  }, options);
}

export async function runAcpHealthCheck(engine) {
  const startedAt = Date.now();
  const probe = isolatedProbe(engine, false);
  try {
    const state = await connectAcpClient(probe, {
      cwdKey: "health", poolKey: "health", normalizedCwd: process.cwd(), env: await buildAcpEnv(engine.id),
      extraArgs: [], fingerprint: "", initializeTimeoutMs: HEALTH_TIMEOUT_MS,
    });
    const { verified } = await stopProbe(state);
    if (!verified) throw new Error("Health probe process exit could not be verified");
    return { ok: true, latencyMs: Date.now() - startedAt, agentInfo: state.agentInfo };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - startedAt, agentInfo: null, error: err?.message || String(err) };
  }
}
