import net from "node:net";
import os from "node:os";
import { spawnCli } from "../core/downstream/execution.mjs";
import { safeKill } from "../core/process-tree.mjs";
import { processBudget } from "./acp-base/pool.mjs";

// The verifiable process-tree kill lives in a dependency-free shared helper under `src/core`
// so the CLI login flows can reuse it without pointing the engine layer at upper modules.
export {
  killProcessTree,
  parseTaskkillPids,
  safeKill,
  safeKillAll,
  snapshotDescendantPids,
} from "../core/process-tree.mjs";

export function proseTitle(text, max = 140) {
  const paragraph = String(text || "").trim().split(/\r?\n\s*\r?\n/).at(-1) || "";
  const lastLine = paragraph.trim().split(/\r?\n/).at(-1) || "";
  const sentence = lastLine.split(/(?<=[.!?])\s+(?=\S)|(?<=[。！？])(?=\S)/).at(-1)?.trim() || "";
  return sentence.length > max ? sentence.slice(0, max - 1).trimEnd() + "…" : sentence;
}

export class UpstreamProtocolError extends Error {
  constructor(engine, version, method, detail) {
    super(`[${engine}${version ? ` ${version}` : ""}] protocol error on ${method}: ${detail}`);
    this.name = "UpstreamProtocolError";
    this.engine = engine;
    this.version = version || "";
    this.method = method;
    this.detail = detail;
  }
}

export function utf8Env(extra = {}) {
  const winDefaults =
    process.platform === "win32"
      ? {
          OS: process.env.OS || "Windows_NT",
          SYSTEMROOT: process.env.SYSTEMROOT || "C:\\Windows",
          WINDIR: process.env.WINDIR || process.env.SYSTEMROOT || "C:\\Windows",
          COMSPEC: process.env.COMSPEC || "C:\\Windows\\system32\\cmd.exe",
          PATHEXT:
            process.env.PATHEXT ||
            ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC",
          PROGRAMDATA: process.env.PROGRAMDATA || "C:\\ProgramData",
          TEMP: process.env.TEMP || process.env.TMP || os.tmpdir(),
          TMP: process.env.TMP || process.env.TEMP || os.tmpdir(),
        }
      : {};
  return {
    ...winDefaults,
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    LANG: process.env.LANG || "C.UTF-8",
    ...extra,
  };
}

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];
const LOOPBACK_PROXY_RE = /^(?:https?|socks\d?):\/\/(127\.0\.0\.1|localhost):(\d+)\/?$/;
const PROXY_PROBE_TIMEOUT_MS = 150;
const PROXY_PROBE_TTL_MS = 15_000;
const proxyReachability = new Map(); // `${host}:${port}` -> { ok, at }

function probeLoopback(host, port) {
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try {
        socket?.destroy();
      } catch {}
      resolve(ok);
    };
    try {
      socket = net.createConnection({ host, port });
    } catch {
      finish(false);
      return;
    }
    socket.setTimeout(PROXY_PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function isLoopbackReachable(host, port) {
  const key = `${host}:${port}`;
  const cached = proxyReachability.get(key);
  const now = Date.now();
  if (cached && now - cached.at < PROXY_PROBE_TTL_MS) return cached.ok;
  const ok = await probeLoopback(host, port);
  proxyReachability.set(key, { ok, at: now });
  return ok;
}

/**
 * Stable fingerprint of the effective proxy configuration.
 *
 * Long-lived CLI processes (Codex app-server, ACP children) capture their proxy
 * environment at spawn time. Comparing this fingerprint against a freshly built
 * env tells us whether the user flipped the proxy state (e.g. turning a local
 * proxy on/off) so an idle process can be recycled instead of running with a
 * stale environment.
 */
export function proxyFingerprint(env) {
  return PROXY_ENV_KEYS.map((k) => `${k}=${env?.[k] || ""}`).join("|");
}

/**
 * Builds the UTF-8 env but drops dead loopback proxies (e.g. an inactive
 * 127.0.0.1:10808 left over from a stopped TUN/VPN tool) that would otherwise
 * blackhole every outbound request. Live loopback proxies and non-loopback
 * proxies are preserved. Reachability is cached per host:port for 15s.
 */
export async function utf8EnvChecked(extra = {}) {
  const env = utf8Env(extra);
  const probes = [];
  for (const key of PROXY_ENV_KEYS) {
    const value = env[key];
    if (!value) continue;
    const match = LOOPBACK_PROXY_RE.exec(String(value).trim());
    if (!match) continue;
    probes.push(
      isLoopbackReachable(match[1], Number(match[2])).then((ok) => {
        if (!ok) env[key] = "";
      })
    );
  }
  if (probes.length) await Promise.all(probes);
  return env;
}

/** One-shot stream-json and headless turns own a child until close, including buffered output. */
export async function runCliProcess(engine, {
  bin, args, cwd, env, input, sessionId, signal, timeoutMs, absoluteTimeoutMs,
}, attach) {
  signal?.throwIfAborted();
  if (!engine.probeOnly) await processBudget.assertRedZoneCapacity();
  const childEnv = { ...await utf8EnvChecked(), ...env };
  signal?.throwIfAborted();
  const proc = spawnCli(bin, args, { cwd, env: childEnv, stdin: input == null ? "ignore" : "pipe" });
  const release = processBudget.trackEphemeral(engine.id, proc);
  const active = engine.activeProcs;
  let key = sessionId || proc;
  active.set(key, proc);
  const bindSession = (id) => {
    if (key === id || active.get(key) !== proc) return;
    active.delete(key);
    key = id;
    active.set(key, proc);
  };

  let timer, onAbort, stopped = true;
  try {
    return await new Promise((resolve, reject) => {
      proc.once("error", reject);
      proc.once("close", (code, signal) => resolve({ code, signal }));
      const limit = Math.min(...[timeoutMs, absoluteTimeoutMs].map(Number).filter(ms => ms > 0));
      if (Number.isFinite(limit)) {
        timer = setTimeout(() => reject(Object.assign(new Error(`[${engine.id}] CLI exceeded ${limit}ms`), { isPromptTimeout: true })), limit);
        timer.unref?.();
      }
      onAbort = () => reject(Object.assign(new Error("CLI turn interrupted"), { isInterrupted: true }));
      signal?.addEventListener("abort", onAbort, { once: true });
      attach(proc, bindSession);
      if (proc.stdin) {
        proc.stdin.on("error", err => { if (err.code !== "EPIPE") reject(err); });
        proc.stdin.end(input);
      }
    });
  } catch (error) {
    // A failed spawn has no pid. Keep any unverified child available to shutdown for a retry.
    if (proc.pid) stopped = (await safeKill(proc)).verified;
    if (!stopped) error.guardHeld = true;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    if (stopped && active.get(key) === proc) active.delete(key);
    release();
  }
}
