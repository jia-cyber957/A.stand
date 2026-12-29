import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "../constants.mjs";
import { safeReadJson } from "../store/fs-utils.mjs";
import { detectUpstreamHosts } from "../upstream-hosts/manager.mjs";
import { clientWakeMode } from "./wake-mode.mjs";

// The MCP session, controlled setup routes and read-only adapter check share these implementations.
export { ClientRegistry, CLIENT_PRESETS } from "../clients.mjs";
export { buildClientSetupBundle } from "../clients-setup.mjs";
export { configureUpstreamHost, detectUpstreamHosts, removeUpstreamHost } from "../upstream-hosts/manager.mjs";
export { listHostDescriptors } from "../upstream-hosts/catalog.mjs";
export * from "./wake-mode.mjs";

/** Probe only the local health endpoint. Never send a token or follow a redirect. */
export async function healthResponds(port, dataDir, { timeoutMs = 2000, allowLegacy = false } = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  try {
    const res = await fetch("http://" + DEFAULT_DAEMON_HOST + ":" + port + "/api/health", {
      redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return false;
    const body = await res.json();
    const expected = createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16);
    return body?.ok === true && (body.dataDirHash === expected || (allowLegacy && !body.dataDirHash));
  } catch {
    return false;
  }
}

/** Inspect existing slots without constructing ClientRegistry, which can repair and save secrets. */
export async function checkUpstreamAdapters({
  homeDir = os.homedir(), env = process.env, dataDir = env.ASTAND_DATA_DIR || env.PLUGIN_DATA || path.join(homeDir, ".astand"),
  port, timeoutMs, rulesSourceFile, skillsSourceDir,
} = {}) {
  const read = name => safeReadJson(path.join(dataDir, name), null);
  const settings = read("settings.json");
  const clients = read("clients.json");
  const tokens = read("secrets.json")?.clientTokens;
  const records = Array.isArray(clients) ? clients : clients?.clients;
  const slots = new Map();
  for (const client of Array.isArray(records) ? records : []) {
    if (typeof client?.id !== "string" || !client.id || slots.has(client.id)) continue;
    if (typeof tokens?.[client.id] === "string" && tokens[client.id]) slots.set(client.id, client);
  }
  const clientRegistry = {
    listPublic: () => Array.from(slots.keys(), id => ({ id })),
    getSetupToken: id => tokens[id],
  };
  const localPort = Number(port ?? read("daemon.json")?.port ?? (env.ASTAND_PORT || DEFAULT_DAEMON_PORT));
  const mcpUrl = "http://" + DEFAULT_DAEMON_HOST + ":" + localPort + "/mcp";
  const rows = detectUpstreamHosts({ homeDir, env, clientRegistry, mcpUrl, rulesSourceFile, skillsSourceDir });
  const hosts = rows.map(host => {
    const client = slots.get(host.clientId);
    const { wakeMode, doorbellCapable } = clientWakeMode(client || host, settings);
    return {
      id: host.id, label: host.label, installed: host.installed,
      status: host.status,
      mcpStatus: host.mcpStatus, rulesStatus: host.rulesStatus, skillsStatus: host.skillsStatus,
      wakeMode, doorbellCapable, handshake: Number.isFinite(Date.parse(client?.firstSeenAt)),
      enabled: client ? client.enabled !== false : null,
    };
  });
  return { reachable: await healthResponds(localPort, dataDir, { timeoutMs }), hosts };
}
