/**
 * Resident-daemon fixtures shared by the daemon end-to-end suites.
 *
 * The daemon is always started on an ephemeral port (`--port 0`) with an
 * isolated `--data-dir`, and every child process is tracked so the suites can
 * guarantee a zero-residue teardown even when a scenario throws.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { DAEMON_BUNDLE, ROOT } from "./paths.mjs";
import { parseRpc, request } from "./http.mjs";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const DAEMON_READY_TIMEOUT_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const LONG_CALL_TIMEOUT_MS = 240_000;

/** Every daemon / bridge child spawned through this module. */
const children = new Set();

/** Track a spawned child so `cleanupChildren()` can guarantee termination. */
export function trackChild(child) {
  children.add(child);
  return child;
}

/** Untrack a child that already exited. */
export function untrackChild(child) {
  children.delete(child);
}

/** Kill every still-running tracked child. */
export function cleanupChildren() {
  for (const child of [...children]) {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {}
  }
  children.clear();
}

/**
 * Environment for a standalone daemon.
 *
 * `ASTAND_DESKTOP_SUPERVISED=0` is mandatory: the supervised daemon shuts
 * itself down when stdin ends, and the suites spawn it with `stdio: ignore`.
 */
export function standaloneTestEnv(extra = {}) {
  const env = { ...process.env, ASTAND_DESKTOP_SUPERVISED: "0", ...extra };
  if (process.platform === "win32" && process.env.SystemRoot) {
    // Diagnostics launches Windows PowerShell 5.1 even when the test starts in
    // PowerShell 7. Resolve its built-in Archive module against the matching
    // system installation.
    env.PSModulePath = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules");
  }
  return env;
}

/**
 * Start `dist/daemon.mjs` and resolve with `{ proc, info }` once the daemon
 * printed its `ASTAND_DAEMON_READY` line.
 */
export function startDaemon({ dataDir, env, readyTimeoutMs = DAEMON_READY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [DAEMON_BUNDLE, "--port", "0", "--data-dir", dataDir, "--print-ready"],
      {
        cwd: ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: env || standaloneTestEnv(),
      }
    );
    trackChild(child);
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error(`daemon did not print the ready line within ${readyTimeoutMs}ms (stderr=${stderr.slice(-800)})`));
    }, readyTimeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith("ASTAND_DAEMON_READY "));
      if (!line || settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve({ proc: child, info: JSON.parse(line.slice("ASTAND_DAEMON_READY ".length)) });
      } catch (err) {
        reject(err);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      untrackChild(child);
      if (settled) return;
      settled = true;
      reject(new Error(`daemon exited early (code=${code}) stderr=${stderr.slice(-800)}`));
    });
  });
}

/** Stop a daemon handle and wait for the process to disappear. */
export async function stopDaemon(handle) {
  const proc = handle?.proc;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((resolve) => proc.once("exit", resolve));
  try { proc.kill(); } catch {}
  const killer = setTimeout(() => {
    try { proc.kill("SIGKILL"); } catch {}
  }, 10_000);
  try {
    await exited;
  } finally {
    clearTimeout(killer);
    untrackChild(proc);
  }
}

/**
 * Local REST console API bound to one daemon handle (X-Astand-UI-Token auth).
 * Every non-2xx response is turned into a thrown Error with the server message.
 */
export function createApi(handle) {
  const port = handle.info.port;
  const uiHeaders = () => ({ "X-Astand-UI-Token": handle.info.uiToken });
  const api = async (method, urlPath, body, opts = {}) => {
    const res = await request(port, method, urlPath, { headers: uiHeaders(), body, ...opts });
    if (res.status >= 400) {
      throw new Error(`${method} ${urlPath} -> HTTP ${res.status}: ${res.json?.error || res.text.slice(0, 300)}`);
    }
    return res.json;
  };
  return {
    raw: api,
    getState: (forceDetect = false, fetchRateLimits = false) =>
      api("GET", `/api/state?forceDetect=${forceDetect ? 1 : 0}&fetchRateLimits=${fetchRateLimits ? 1 : 0}`),
    getTelemetry: () => api("GET", "/api/telemetry?limit=30"),
    getSessions: () => api("GET", "/api/sessions?limit=500"),
    getJobs: (limit = 120) => api("GET", `/api/jobs?limit=${limit}&offset=0`),
    getJobDetail: (jobId) => api("GET", `/api/jobs/${encodeURIComponent(jobId)}`),
    updateSettings: (patch) => api("POST", "/api/settings", patch),
    // The retired v1 `agent_relay_ui_upsert_model` schema defaulted mode to "api".
    upsertModel: (input) => api("POST", "/api/models", { mode: "api", ...input }),
    deleteModel: (modelId) => api("DELETE", `/api/models/${encodeURIComponent(modelId)}`),
    upsertChannel: (input) => api("POST", "/api/channels", input),
    deleteChannel: (channelId) => api("DELETE", `/api/channels/${encodeURIComponent(channelId)}`),
    removeChannelModel: (channelId, body) =>
      api("POST", `/api/channels/${encodeURIComponent(channelId)}/remove-model`, body),
    fetchModels: (input) => api("POST", "/api/fetch-models", input),
    testConnection: (input) => api("POST", "/api/test-connection", input),
    sessionAction: (input) => api("POST", "/api/session-action", input),
    dismissInterrupted: (jobId) => api("POST", "/api/dismiss-interrupted", { jobId }),
  };
}

/** One Streamable HTTP MCP session (per-client Bearer token auth). */
export function createMcpSession(handle, token) {
  const port = handle.info.port;
  let sessionId = "";
  let nextId = 1;
  const post = (message, sid, timeoutMs) =>
    request(port, "POST", "/mcp", {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Astand-Token": token,
        Accept: "application/json, text/event-stream",
        ...(sid ? { "mcp-session-id": sid, "mcp-protocol-version": MCP_PROTOCOL_VERSION } : {}),
      },
      body: message,
      timeoutMs,
    });
  return {
    get sessionId() { return sessionId; },
    async connect(clientName) {
      const res = await post(
        {
          jsonrpc: "2.0",
          id: nextId++,
          method: "initialize",
          params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: "9.9.9" } },
        },
        "",
        undefined
      );
      assert.equal(res.status, 200, `MCP initialize failed: ${res.status} ${res.text.slice(0, 400)}`);
      const rpc = parseRpc(res);
      assert.ok(rpc?.result, `MCP initialize returned no result: ${res.text.slice(0, 400)}`);
      sessionId = res.headers["mcp-session-id"];
      assert.ok(sessionId, "MCP initialize did not return an mcp-session-id header");
      const notify = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionId, undefined);
      assert.ok([200, 202, 204].includes(notify.status), `initialized notification status ${notify.status}`);
      return rpc.result;
    },
    async listTools() {
      const res = await post({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} }, sessionId, undefined);
      assert.equal(res.status, 200, `tools/list failed: ${res.status} ${res.text.slice(0, 300)}`);
      return parseRpc(res)?.result?.tools || [];
    },
    async callTool({ name, arguments: args }, timeoutMs) {
      // A long-running ask/poll call needs far more head-room than a status probe.
      const effective = timeoutMs ?? (name === "agent_relay_session" ? REQUEST_TIMEOUT_MS : LONG_CALL_TIMEOUT_MS);
      const res = await post(
        { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args || {} } },
        sessionId,
        effective
      );
      assert.equal(res.status, 200, `tools/call ${name} failed: ${res.status} ${res.text.slice(0, 400)}`);
      const rpc = parseRpc(res);
      if (rpc?.error) throw new Error(`tools/call ${name} error: ${rpc.error.message}`);
      assert.ok(rpc?.result, `tools/call ${name} returned no result: ${res.text.slice(0, 400)}`);
      return rpc.result;
    },
    async close() {
      if (!sessionId) return;
      try {
        await request(port, "DELETE", "/mcp", {
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Astand-Token": token,
            Accept: "application/json, text/event-stream",
            "mcp-session-id": sessionId,
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          },
          timeoutMs: 5_000,
        });
      } catch {}
      sessionId = "";
    },
  };
}
