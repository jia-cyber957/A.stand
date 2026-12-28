import { spawn } from "node:child_process";
import readline from "node:readline";
import { buildAcpEnv, launchForShell } from "./env.mjs";
import { collectAcpModelOptions } from "./options.mjs";
import { connectAcpClient, resolveAcpBinary } from "./client.mjs";
import { closeAcpClient } from "../acp-base/lifecycle.mjs";
import { SLOT_TIER_COLD } from "../acp-base/pool.mjs";

const MODELS_TTL_MS = 300_000, MODELS_EMPTY_RETRY_MS = 15_000, MODELS_TIMEOUT_MS = 25_000, HEALTH_TIMEOUT_MS = 15_000;

/**
 * Discover the CLI's real model catalog through a throwaway `session/new`.
 * Uses a separate, short-lived transport; never borrows or populates the work pool.
 */
export function listAcpModels(engine, ctx, force = false) {
  const hasConcrete = engine.latestModels.some((m) => m && !m.isDefault);
  const ttl = hasConcrete ? MODELS_TTL_MS : MODELS_EMPTY_RETRY_MS;
  if (!force && engine.modelsFetchedAt > 0 && Date.now() - engine.modelsFetchedAt < ttl) return engine.latestModels;
  if (engine.modelsPromise) return engine.modelsPromise;
  engine.modelsPromise = (async () => {
    const probe = { ...engine, probeOnly: true, deferrableProbe: !force, clients: new Map(), sessions: new Map() };
    const controller = new AbortController();
    let timer, connecting;
    // Pool A #53: no synthetic `cli:<id>:default` fallback. An engine with no
    // discovered models simply has an empty catalog (UI shows 尚未选择模型).
    try {
      const env = await buildAcpEnv(engine.id);
      connecting = connectAcpClient(probe, { cwdKey: "probe", poolKey: "probe", normalizedCwd: process.cwd(),
        env, extraArgs: [], fingerprint: "", signal: controller.signal });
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
      // Strip any cached legacy pseudo-default rows from a previous version.
      const priorConcrete = (engine.latestModels || []).filter((m) => m?.id && !/^cli:[^:]+:default$/.test(m.id) && m.id !== "cli-codex-default" && m.id !== "cli-claude-default");
      engine.latestModels = discovered.length > 0 ? discovered : priorConcrete;
    } catch {
      engine.latestModels = (engine.latestModels || []).filter((m) => m?.id && !/^cli:[^:]+:default$/.test(m.id) && m.id !== "cli-codex-default" && m.id !== "cli-claude-default");
    } finally {
      clearTimeout(timer);
      controller.abort();
      const stops = await Promise.all([...probe.clients.values()].map((state) => closeAcpClient(state, { force: true })));
      await connecting?.catch(() => {});
      engine.modelsFetchedAt = Date.now();
      engine.modelsPromise = null;
      if (stops.some((result) => !result.verified)) throw Object.assign(new Error("Model probe process exit could not be verified"), {
        probeExitUnverified: true,
      });
    }
    return engine.latestModels;
  })();
  return engine.modelsPromise;
}

export async function runAcpHealthCheck(engine) {
  const startedAt = Date.now();
  let proc = null, timer = null, state = null, ticket;
  try {
    const bin = resolveAcpBinary(engine);
    const launched = launchForShell(bin.command, engine.descriptor.args || [], bin.useShell);
    const env = await buildAcpEnv(engine.id);
    ticket = await engine.processBudget.acquire({ lane: "probe", tier: SLOT_TIER_COLD, deferrable: false });
    // Health probes hold the reservation for their entire short lifetime.
    proc = spawn(launched.command, launched.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(launched.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      env,
    });
    // Bind the reservation to a real state: an unbound ticket would leave a slot the
    // pool can never reclaim if the exit below cannot be verified. `inUse` keeps the
    // probe un-evictable while it runs and is cleared before the close so a retired
    // slot stays retryable.
    state = { proc, pending: new Map(), budgetTicket: ticket, initialized: false, inUse: 1 };
    ticket.bind(state, () => closeAcpClient(state, { force: true }));
    const agentInfo = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`[${engine.id}] ACP initialize timeout`)), HEALTH_TIMEOUT_MS);
      timer.unref?.();
      proc.on("error", reject);
      proc.on("exit", () => reject(new Error(`[${engine.id}] ACP process exited during initialize`)));
      readline.createInterface({ input: proc.stdout }).on("line", (line) => {
        let msg;
        try { msg = JSON.parse(String(line || "").trim()); } catch { return; }
        if (msg.id !== 1) return;
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result?.agentInfo || null);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-relay", version: "1.0.0" } } })}\n`);
    });
    return { ok: true, latencyMs: Date.now() - startedAt, agentInfo };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - startedAt, agentInfo: null, error: err?.message || String(err) };
  } finally {
    if (timer) clearTimeout(timer);
    if (state) {
      state.inUse = 0;
      const result = await closeAcpClient(state, { force: true });
      if (!result.verified) return { ok: false, error: "Health probe process exit could not be verified", latencyMs: Date.now() - startedAt };
    } else ticket?.release();
  }
}
