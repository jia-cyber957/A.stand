import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { CODEX_BROKEN_GUI_PLUGINS, CODEX_OFFICE_PLUGINS } from "../../core/constants.mjs";
import { UpstreamProtocolError } from "../base.mjs";
import { parseRateLimitSnapshot } from "./quota.mjs";

/** Initial connect plus two retries, so a flapping account scope can never spin forever. */
export const CODEX_CONNECT_MAX_ATTEMPTS = 3;

/**
 * Drive `attempt()` until it reports a settled connection.
 *
 * `ensureConnected()` used to recurse on every in-flight connection and on every account-scope
 * flip. With multi-account rotation mutating `CODEX_HOME` between reads, that recursion had no
 * bound and could keep re-entering itself. Attempts are capped here instead, and the caller gets
 * a real error rather than a hang.
 *
 * `attempt()` resolves `true` once the engine is connected to the scope it resolves right now, and
 * `false` when another pass is needed.
 */
export async function connectCodexBounded(attempt, maxAttempts = CODEX_CONNECT_MAX_ATTEMPTS) {
  for (let i = 1; i <= maxAttempts; i++) {
    if (await attempt()) return;
  }
  throw new Error(
    `Codex app-server did not settle on the active account scope after ${maxAttempts} attempts`
  );
}

/**
 * MCP server names A.stand may be registered under inside a host CLI. They are switched off for
 * the lifetime of our own `codex app-server` child so a sub-agent turn can never re-enter
 * A.stand. This is a runtime `-c` override only: the user's `~/.codex/config.toml` is only ever
 * READ (never written) so we know which of these servers actually exist.
 */
export const NESTED_RELAY_MCP_SERVERS = Object.freeze(["a-stand", "agent-relay"]);

// `[mcp_servers.<name>]`, `[mcp_servers."<name>"]` and `[mcp_servers.'<name>']` are all valid TOML.
const MCP_SERVER_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*\]/;

/** Resolve `config.toml` for an explicit path, an explicit CODEX_HOME, or the live Codex home. */
export function resolveCodexConfigTomlPath({ configTomlPath, codexHome } = {}) {
  if (typeof configTomlPath === "string" && configTomlPath.trim()) return path.resolve(configTomlPath);
  const home = typeof codexHome === "string" && codexHome.trim()
    ? codexHome.trim()
    : process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(path.resolve(home), "config.toml");
}

/**
 * Collect every `[mcp_servers.<name>]` table declared in `config.toml`.
 *
 * Returns `null` when the file cannot be read: Codex rejects `-c mcp_servers.<name>...` for a
 * server that is not declared (`invalid transport in mcp_servers.<name>` → `code=1`), so an
 * unknown config must never produce an override.
 */
export function readCodexMcpServerNames(configTomlPath) {
  let text;
  try {
    if (!configTomlPath || !fs.statSync(configTomlPath).isFile()) return null;
    text = fs.readFileSync(configTomlPath, "utf8");
  } catch {
    return null;
  }
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = MCP_SERVER_TABLE.exec(line);
    if (!match) continue;
    const name = match[1] ?? match[2] ?? match[3] ?? "";
    if (name) names.add(name);
  }
  return names;
}

/**
 * Only the relay MCP servers that are really declared in the host's `config.toml` may be
 * disabled via `-c`. Unknown names are skipped so `codex app-server` can never fail its config
 * load (the Turn-1 prompt anti-recursion guard still covers the rest).
 */
export function nestedRelayOverrides(options = {}) {
  const names = readCodexMcpServerNames(resolveCodexConfigTomlPath(options));
  if (!names) return [];
  return NESTED_RELAY_MCP_SERVERS.filter((name) => names.has(name));
}

/**
 * D7 (#22): the two non-secret A.stand subdirectories a Codex `workspace-write` turn may consult.
 * The data-dir root, credentials, trusted job checkpoints and worktrees stay outside this allowlist.
 */
export function codexWritableRoots(dataDir) {
  const root = typeof dataDir === "string" ? dataDir.trim() : "";
  if (!root) return [];
  return [path.join(root, "extensions", "skills"), path.join(root, "handoff-logs")];
}

/** TOML inline array of basic strings; JSON escaping keeps Windows backslashes valid. */
export function tomlStringArray(values) {
  return `[${values.map((value) => JSON.stringify(String(value))).join(",")}]`;
}

const EARLY_EVENT_MAX_THREADS = 16;
const EARLY_EVENT_MAX_MESSAGES = 32;
// Exceeds the 45s/60s Codex RPC timeout so slow review/start responses never lose early alias frames.
const EARLY_EVENT_TTL_MS = 90_000;

/** Turn-scoped notifications worth holding until the requesting turn's response lands. */
export function isBufferedThreadEvent(method) {
  const name = String(method || "");
  return name === "thread/tokenUsage/updated" || name === "turn/started" ||
    name === "turn/completed" || name === "error" || name.startsWith("item/");
}

function earlyEvents(engine) {
  if (!(engine.earlyThreadEvents instanceof Map)) engine.earlyThreadEvents = new Map();
  return engine.earlyThreadEvents;
}

function pruneEarlyEvents(store, now) {
  for (const [threadId, entry] of store) {
    if (entry.expiresAt <= now || !entry.events.length) store.delete(threadId);
  }
}

/**
 * Hold a notification for a thread nobody is listening to yet. `review/start` can deliver
 * `thread/tokenUsage/updated` and `turn/completed` for `reviewThreadId` BEFORE its own response,
 * so those frames are buffered (bounded: 16 threads x 32 messages, 15s TTL) and replayed.
 */
export function bufferEarlyThreadEvent(engine, threadId, message, now = Date.now()) {
  if (!threadId) return;
  const store = earlyEvents(engine);
  pruneEarlyEvents(store, now);
  const existing = store.get(threadId);
  if (existing) {
    existing.events.push(message);
    if (existing.events.length > EARLY_EVENT_MAX_MESSAGES) existing.events.shift();
    existing.expiresAt = now + EARLY_EVENT_TTL_MS;
    // Re-insert so iteration order stays least-recently-used first.
    store.delete(threadId);
    store.set(threadId, existing);
    return;
  }
  store.set(threadId, { events: [message], expiresAt: now + EARLY_EVENT_TTL_MS });
  while (store.size > EARLY_EVENT_MAX_THREADS) store.delete(store.keys().next().value);
}

/**
 * Register `listener` for `threadId` and synchronously replay any buffered frames in FIFO order.
 * The buffer entry is always consumed, so a replayed frame can never be delivered twice.
 * `replay: false` discards leftovers instead — a resumed turn must never adopt a previous turn's
 * trailing `turn/completed` from the same thread.
 */
export function attachTurnListener(engine, threadId, listener, { replay = true, now = Date.now() } = {}) {
  engine.turnListeners.set(threadId, listener);
  const store = earlyEvents(engine);
  const entry = store.get(threadId);
  if (!entry) return listener;
  store.delete(threadId);
  if (!replay || entry.expiresAt <= now) return listener;
  for (const message of entry.events) {
    try {
      listener(message);
    } catch {
      // A listener failure must never corrupt the transport or swallow later frames.
    }
  }
  return listener;
}

export function clearEarlyThreadEvents(engine) {
  earlyEvents(engine).clear();
}

/**
 * Deliver a notification to its thread listener, or buffer it when the owning turn has not
 * registered yet. Returns true when the message was handled (delivered or buffered).
 */
export function routeThreadNotification(engine, msg) {
  const threadId = msg?.params?.threadId;
  if (!threadId) return false;
  const listener = engine.turnListeners.get(threadId);
  if (listener) {
    listener(msg);
    return true;
  }
  if (!isBufferedThreadEvent(msg.method)) return false;
  bufferEarlyThreadEvent(engine, threadId, msg);
  return true;
}

export function buildCodexStartupArgs(keepOffice, options = {}) {
  const disabled = [...CODEX_BROKEN_GUI_PLUGINS, ...(keepOffice ? [] : CODEX_OFFICE_PLUGINS)];
  const relayPluginId = process.env.AGENT_RELAY_CODEX_PLUGIN_ID;
  if (relayPluginId) disabled.push(relayPluginId);
  const writableRoots = codexWritableRoots(options.dataDir);
  return [
    "app-server",
    "--stdio",
    "-c",
    "notify=[]",
    "-c",
    'model_reasoning_summary="detailed"',
    ...(readCodexMcpServerNames(resolveCodexConfigTomlPath(options))?.has("node_repl")
      ? ["-c", "mcp_servers.node_repl.enabled=false"] : []),
    // Same override form Codex already accepts for node_repl. Only servers that are really
    // declared in the host's config.toml are overridden: an unknown name makes Codex reject the
    // whole configuration (`invalid transport`) and exit with code=1 before the handshake.
    ...nestedRelayOverrides(options).flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
    // D7 allowlist: workspace-write turns may only consult these two non-secret subdirectories.
    ...(writableRoots.length
      ? ["-c", `sandbox_workspace_write.writable_roots=${tomlStringArray(writableRoots)}`]
      : []),
    ...disabled.flatMap((p) => ["-c", `plugins."${p}".enabled=false`]),
  ];
}

/**
 * Trust only the recorded sandbox of a known thread. Unbound approvals fail closed.
 */
export function handleCodexServerRequest(engine, ctx, msg) {
  const tid = msg.params?.threadId;
  const mode=tid ? engine.threadSandboxes?.get(tid) : "";
  const isReadOnly=mode!=="workspace-write" && mode!=="danger-full-access";

  if (
    msg.method === "item/commandExecution/requestApproval" ||
    msg.method === "item/fileChange/requestApproval" ||
    msg.method === "execCommandApproval" ||
    msg.method === "applyPatchApproval" ||
    msg.method === "item/permissions/requestApproval"
  ) {
    ctx.sendRaw({
      id: msg.id,
      result: { decision: isReadOnly ? "decline" : "accept" },
    });
    return;
  }

  if (msg.method === "item/tool/requestUserInput") {
    ctx.sendRaw({ id: msg.id, result: { answers: {} } });
    return;
  }

  ctx.sendRaw({ id: msg.id, result: { decision: "decline" } });
}

/**
 * Spawn the Codex app-server, wire its stdio JSON-RPC transport and run the
 * `initialize` handshake. Connection teardown (pending rejects, listener
 * fan-out, quota invalidation) stays bound to this child only.
 */
export async function connectCodexAppServer(engine, ctx, { bin, args, env, scope, fp, generation }) {
  const ticket = engine.budgetTicket;
  const proc = engine.proc = spawn(bin.command, [...(bin.prefixArgs || []), ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: bin.useShell,
    env,
  });
  engine.proxyFingerprint = fp;

  const onExit = (code, signal) => {
    if (engine.proc !== proc) return;
    clearTimeout(engine.idleTimer);
    if (!engine.stopping) ticket?.release();
    const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
    for (const p of engine.pending.values()) p.reject(err);
    engine.pending.clear();
    for (const listener of engine.turnListeners.values()) {
      listener({ method: "__process_exit__", params: { code, signal } });
    }
    engine.turnListeners.clear();
    clearEarlyThreadEvents(engine);
    engine.activeTurns.clear();
    engine.loadedThreads.clear();
    engine.threadSandboxes.clear();
    engine.initialized = false;
    engine.proc = null;
    ctx.invalidateQuota();
  };
  proc.once("exit", onExit);
  proc.once("close", onExit);
  proc.on("error", (error) => {
    if (engine.proc !== proc) return;
    for (const p of engine.pending.values()) p.reject(error);
    engine.pending.clear();
  });

  const rlOut = readline.createInterface({ input: proc.stdout });
  rlOut.on("line", (line) => {
    if (engine.proc !== proc) return;
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = engine.pending.get(msg.id);
      if (p) {
        engine.pending.delete(msg.id);
        if (msg.error) {
          p.reject(
            new UpstreamProtocolError("codex", engine.serverVersion, p.method, JSON.stringify(msg.error))
          );
        } else {
          p.resolve(msg.result);
        }
      }
    } else if (msg.id !== undefined && msg.method) {
      handleCodexServerRequest(engine, ctx, msg);
    } else if (msg.method) {
      if (msg.method === "account/rateLimits/updated" && msg.params?.rateLimits &&
          engine.connectionAccountScope === scope && scope === engine.currentAccountScope()) {
        engine.latestRateLimits = parseRateLimitSnapshot(msg.params.rateLimits, {
          generation,
          accountScope: scope,
        });
        if (engine.latestRateLimits) engine.latestRateLimits.codexIdentity = engine.connectionAccountIdentity;
      }
      const tid = msg.params?.threadId;
      if (tid) {
        if (msg.method === "turn/started" && engine.turnListeners.has(tid)) {
          ctx.setActiveTurnId(tid, msg.params.turn?.id);
        }
        routeThreadNotification(engine, msg);
      }
    }
  });

  const rlErr = readline.createInterface({ input: proc.stderr });
  rlErr.on("line", (line) => {
    if (!line.trim()) return;
    engine.stderrRing.push(line.trim());
    if (engine.stderrRing.length > 40) engine.stderrRing.shift();
  });

  const initRes = await ctx.request("initialize", {
    clientInfo: { name: "agent-relay", title: "A.stand", version: "1.0.0" },
    capabilities: { experimentalApi: false },
  });
  if (engine.proc !== proc) throw new Error("Codex app-server disconnected during initialization");
  const ua = initRes?.userAgent || "";
  const verMatch = ua.match(/\/([0-9]+\.[0-9]+\.[0-9]+)/);
  engine.serverVersion = verMatch ? verMatch[1] : "";
  ctx.sendRaw({ method: "initialized" });
  engine.initialized = true;
}
