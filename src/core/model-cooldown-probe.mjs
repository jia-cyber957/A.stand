import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { safeKillAll, utf8EnvChecked } from "../engines/base.mjs";
import { codexQuotaExhaustion, isFreshCodexQuota } from "../engines/codex/quota.mjs";

/**
 * Single-model health probes used by `ModelCooldowns` when a cooldown bucket expires.
 *
 * An API model is probed with one minimal HTTP request; a CLI model gets a real throwaway turn
 * in a temporary directory. Both paths are bounded and must prove their process exited before
 * the temporary directory is removed — an unverified exit preserves the directory instead.
 */

export const PROBE_TIMEOUT_MS = 25_000;

/** The latest finite future reset instant out of a set of reset windows. */
export function latestReset(windows, now) {
  const future = windows.filter((ms) => Number.isFinite(ms) && ms > now && ms <= 8.64e15);
  return future.length ? Math.max(...future) : undefined;
}

export function failureResetWindows(engine, error, resetWindows) {
  const windows = resetWindows(engine, error);
  if (!windows || engine?.id !== "codex") return windows;
  const snapshot = engine.latestRateLimits;
  const now = Date.now();
  return isFreshCodexQuota(snapshot, now) ? [codexQuotaExhaustion(snapshot, now)?.resetsAtMs] : [];
}

export async function probeApi(model, signal) {
  const base = model.baseUrl?.replace(/\/+$/, "");
  if (!base || !model.apiKey || !model.modelName) throw new Error("API model connection details are missing");
  const response = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${model.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: model.modelName, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
    signal,
  });
  const body = await response.json().catch(() => null);
  if (response.ok && !body?.error && Array.isArray(body?.choices) && body.choices.length) return;
  const detail = body?.error?.message ?? body?.error ?? body?.message ?? "";
  const error = new Error(`HTTP ${response.status} ${typeof detail === "string" ? detail : ""}`);
  error.providerCode = String(body?.error?.code ?? "");
  error.error = body?.error;
  error.status = response.status;
  error.headers = response.headers;
  throw error;
}

async function stopProbeEngine(engine) {
  const children = [
    engine.proc,
    ...(engine.activeProcs?.values() ?? []),
    ...Array.from(engine.clients?.values() ?? [], ({ proc }) => proc),
  ].filter(Boolean);
  try {
    const result = await engine.shutdown?.();
    if (typeof result?.verified === "boolean") return result;
  } catch {
    if (!children.length) return { exited: false, verified: false, unverifiedPids: [] };
  }
  return safeKillAll(children, { timeoutMs: 1200, treeGraceMs: 250 });
}

export async function probeCli(model, signal, createCliEngine, resetWindows, launchOverlay) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "astand-model-probe-"));
  let engine;
  let onAbort;
  let turnError;
  try {
    // The session adapters prepare their environment before spawning. Warm the shared proxy check first.
    await utf8EnvChecked();
    signal.throwIfAborted();
    engine = createCliEngine(model.engine);
    if (!engine) throw new Error("CLI engine is unavailable");
    // Cooldown recovery probes run in the dedicated Probe Lane so a short-lived probe can
    // never evict a live business L2/L3 hot slot. They are background work, so they also
    // defer while the host sits in the yellow/red memory watermark.
    engine.probeOnly = true;
    engine.deferrableProbe = true;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const turn = engine.runTurn({
      cwd, model, role: "oracle", sandbox: "read-only", effort: "low",
      prompt: "hi\nReply with OK. Do not use tools.",
      signal, launchOverlay, idleTimeoutMs: PROBE_TIMEOUT_MS, absoluteTimeoutMs: PROBE_TIMEOUT_MS,
      onSessionReady: () => signal.throwIfAborted(),
    });
    const result = await Promise.race([turn, aborted]);
    const text = result?.text?.trim();
    if (!result?.interrupted && /^ok[.!]?$/i.test(text)) return;
    throw new Error(text || "CLI health probe received no reply");
  } catch (error) {
    turnError = error;
    const windows = failureResetWindows(engine, error, resetWindows);
    if (windows) error.resetsAtMs = latestReset(windows, Date.now());
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    const stopped = engine ? await stopProbeEngine(engine) : null;
    if (stopped?.verified === false) {
      throw Object.assign(
        new Error(`Could not verify model probe exit; preserved working directory: ${cwd}`, { cause: turnError }),
        { probeExitUnverified: true },
      );
    } else {
      await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
