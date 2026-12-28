import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listAllExtensibleCliDefs } from "./cli-registry.mjs";
import { PLUGIN_VERSION } from "./constants.mjs";
import { collectDiagnosticSecrets, scrub } from "./diagnostics.mjs";
import { partitionCooldowns } from "./model-cooldown.mjs";

const ROLE_NAMES = ["oracle", "hephaestus"];
const BUILTIN_COMMANDS = { codex: "codex", "claude-code": "claude", "deepseek-harness": "dsh" };
const IS_WINDOWS = process.platform === "win32";

async function windowsBuiltinPaths(id) {
  if (!IS_WINDOWS) return [];
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const npmRoot = path.join(appData, "npm", "node_modules");
  if (id === "deepseek-harness") return [path.join(npmRoot, "@deepseek-ai", "dsh", "lib", "bin.js")];
  if (id !== "codex") return [];
  const codexRoot = path.join(npmRoot, "@openai", "codex");
  const vendorBinary = path.join("vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  const desktopRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin");
  const builds = await fs.readdir(desktopRoot, { withFileTypes: true }).catch(() => []);
  return [
    path.join(codexRoot, "node_modules", "@openai", "codex-win32-x64", vendorBinary),
    path.join(codexRoot, vendorBinary),
    ...builds.filter((entry) => entry.isDirectory()).map((entry) => path.join(desktopRoot, entry.name, "codex.exe")),
  ];
}

async function checkDaemon(store, orchestrator, { host, port, startedAt, listening }, secrets, signal) {
  const alive = listening !== false && !orchestrator?.shuttingDown;
  const dataDir = typeof store.dataDir === "string" ? store.dataDir : null;
  const start = Date.parse(startedAt);
  const uptimeSec = Math.floor(Number.isFinite(start) ? Math.max(0, Date.now() - start) / 1000 : process.uptime());
  const details = {
    alive, pid: process.pid, host: typeof host === "string" ? scrub(host, secrets) : null,
    port: Number.isInteger(port) ? port : null, uptimeSec,
    dataDir: dataDir ? scrub(dataDir, secrets) : null, exists: false, writable: false,
  };
  if (dataDir) {
    const stat = await fs.stat(dataDir).catch(() => null);
    signal.throwIfAborted();
    details.exists = Boolean(stat);
    if (stat?.isDirectory()) {
      details.writable = await fs.access(dataDir, fsConstants.W_OK).then(() => true, () => false);
    }
  }
  if (!alive) return { status: "fail", summary: "Daemon is stopping.", remediation: "Restart the daemon.", details };
  if (!details.writable) {
    return {
      status: "fail",
      summary: details.exists ? "Data directory is unavailable for writing." : "Data directory cannot be found or accessed.",
      remediation: "Check the daemon data directory path and permissions.",
      details,
    };
  }
  return { status: "ok", summary: "Daemon is running and the data directory is writable.", details };
}

async function checkClients(store, registry, signal) {
  let clients;
  if (registry) {
    clients = registry.listPublic();
  } else if (store.dataDir) {
    const text = await fs.readFile(path.join(store.dataDir, "clients.json"), { encoding: "utf8", signal })
      .catch((err) => { if (err.code === "ENOENT") return "[]"; throw err; });
    const saved = JSON.parse(text);
    clients = Array.isArray(saved) ? saved : saved.clients;
  }
  const records = (clients ?? []).filter((client) => client && typeof client === "object");
  const enabled = records.filter((client) => client.enabled !== false && client.status !== "paused");
  const details = {
    total: records.length, enabled: enabled.length, paused: records.length - enabled.length,
    connected: enabled.filter((client) => client.status === "connected").length,
  };
  if (!details.enabled) {
    return {
      status: "warn",
      summary: details.total ? "All registered upstream clients are paused." : "No upstream clients are registered.",
      remediation: details.total ? "Enable an upstream client." : "Register an upstream client for daemon MCP access.",
      details,
    };
  }
  return { status: "ok", summary: `${details.enabled} enabled, ${details.connected} marked connected.`, details };
}

function checkRoles(store, getRole, getCooldown) {
  const details = Object.fromEntries(ROLE_NAMES.map((role) => {
    const { queue, queueIds = [] } = getRole(role);
    const { skippedCooldowns, available } = partitionCooldowns(queue, getCooldown);
    return [role, {
      configured: queueIds.length || queue.length, resolved: queue.length, activeCooldowns: skippedCooldowns.length,
      exhausted: queue.length > 0 && available.length === 0,
    }];
  }));
  const blocked = ROLE_NAMES.filter((role) => !details[role].resolved || details[role].exhausted);
  const summary = ROLE_NAMES.map((role) => {
    const { configured, resolved, activeCooldowns } = details[role];
    return `${role}: ${resolved}/${configured} configured models resolved, ${activeCooldowns} cooling down`;
  }).join(" | ");
  if (store.settings?.enabled === false) {
    return { status: "warn", summary: `Relay is disabled. ${summary}.`, remediation: "Enable the relay before dispatching jobs.", details };
  }
  if (blocked.length) {
    return {
      status: "fail", summary: `${summary}.`, details,
      remediation: "Configure a model for each empty queue or wait for cooldown recovery. Add a fallback where needed.",
    };
  }
  const degraded = Object.values(details).some(({ configured, resolved, activeCooldowns }) => resolved < configured || activeCooldowns > 0);
  return { status: degraded ? "warn" : "ok", summary: `${summary}.`, details };
}

function binaryCandidates(command, windowsPaths, cachedPath) {
  if (!command) return [];
  const candidates = cachedPath ? [cachedPath] : [];
  const names = IS_WINDOWS && !/\.(?:exe|cmd|bat|com)$/i.test(command)
    ? [`${command}.exe`, `${command}.cmd`, `${command}.bat`, `${command}.com`] : [command];
  if (path.isAbsolute(command)) candidates.push(...names);
  else {
    const searchPath = process.env.PATH || process.env.Path || "";
    for (const dir of searchPath.split(path.delimiter)) {
      const clean = dir.trim().replace(/^"(.*)"$/, "$1");
      if (clean) candidates.push(...names.map((name) => path.join(clean, name)));
    }
  }
  if (IS_WINDOWS) {
    for (const candidate of windowsPaths ?? []) {
      const expanded = candidate.replace(/%([^%]+)%/g, (match, name) => process.env[name] || match);
      if (path.isAbsolute(expanded)) candidates.push(expanded);
    }
  }
  return candidates;
}

async function hasBinary(candidates, signal) {
  for (const candidate of new Set(candidates)) {
    signal.throwIfAborted();
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      signal.throwIfAborted();
      await fs.access(candidate, IS_WINDOWS ? fsConstants.F_OK : fsConstants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

async function checkEngines(store, orchestrator, getRole, getCooldown, signal, secrets) {
  const models = new Map();
  for (const model of store.settings?.models ?? []) {
    if (model.mode === "api") models.set(model.id, store.getModelById?.(model.id) ?? model);
  }
  for (const role of ROLE_NAMES) {
    for (const model of getRole(role).queue) models.set(model.id, model);
  }
  const cliModels = new Map();
  for (const model of models.values()) {
    if (model.mode !== "cli") continue;
    if (!cliModels.has(model.engine)) cliModels.set(model.engine, []);
    cliModels.get(model.engine).push(model);
  }
  const custom = store.settings?.customCliEngines ?? [];
  const defs = new Map(listAllExtensibleCliDefs(custom).map((def) => [def.id, def]));
  for (const def of defs.values()) {
    if (def.custom && !cliModels.has(def.id)) cliModels.set(def.id, []);
  }
  const cli = await Promise.all([...cliModels.entries()].map(async ([id, group]) => {
    const def = defs.get(id);
    const builtin = Object.hasOwn(BUILTIN_COMMANDS, id);
    const command = builtin ? BUILTIN_COMMANDS[id] : def?.command;
    const cached = orchestrator?.doctorCliDetection?.get(id);
    const cachedPath = cached && (builtin || cached.command === command) ? cached.binaryPath : null;
    const candidates = binaryCandidates(command, def?.windowsPaths, cachedPath);
    const binaryFound = await hasBinary(candidates, signal)
      || (builtin && !signal.aborted && await hasBinary(await windowsBuiltinPaths(id), signal));
    const cachedStatus = cachedPath && ["ready", "unauthenticated", "node_too_old"].includes(cached.status) ? cached.status : null;
    return { id: scrub(id, secrets), binaryFound, cachedStatus, activeCooldowns: group.filter((model) => getCooldown(model.id)).length };
  }));

  const channels = new Map((store.settings?.channels ?? []).map((channel) => [
    channel.id, store.getChannelById?.(channel.id) ?? channel,
  ]));
  for (const model of models.values()) {
    if (model.mode === "api" && !channels.has(model.channelId || model.id)) {
      channels.set(model.channelId || model.id, model);
    }
  }
  const apiChannels = [...channels.values()].map((channel) => {
    const endpoint = URL.canParse(channel.baseUrl) ? new URL(channel.baseUrl) : null;
    const endpointConfigured = Boolean(endpoint && ["http:", "https:"].includes(endpoint.protocol));
    const credentialsConfigured = Boolean(channel.apiKey);
    const ids = channel.models?.map((model) => model.id) ?? [channel.id];
    return {
      id: scrub(channel.channelId || channel.id, secrets), endpointConfigured, credentialsConfigured,
      activeCooldowns: ids.filter(getCooldown).length, reachability: "unchecked",
    };
  });
  const cliIssues = cli.filter((item) => !item.binaryFound || ["unauthenticated", "node_too_old"].includes(item.cachedStatus)).length;
  const apiIssues = apiChannels.filter((item) => !item.endpointConfigured || !item.credentialsConfigured).length;
  const details = { cli, apiChannels };
  const summary = `${cli.length - cliIssues}/${cli.length} CLI engines pass local checks. ${apiChannels.length - apiIssues}/${apiChannels.length} API channels have endpoint and credential metadata.`;
  if (!cli.length && !apiChannels.length) {
    return { status: "warn", summary: "No CLI engines or API channels are configured.", remediation: "Assign a CLI model or configure an API channel.", details };
  }
  return {
    status: cliIssues || apiIssues ? "warn" : "ok", summary, details,
    ...(cliIssues || apiIssues ? { remediation: "Check missing CLI binaries, cached login or runtime status, and API channel settings." } : {}),
  };
}

export async function runEnvironmentDoctor({ store, orchestrator, daemonInfo = {}, version = PLUGIN_VERSION, timeoutMs = 4000 }) {
  const generatedAt = new Date().toISOString();
  const secrets = collectDiagnosticSecrets(store, daemonInfo.extraSecrets);
  const controller = new AbortController();
  const signal = controller.signal;
  const limit = Number.isFinite(timeoutMs) ? Math.min(2_147_483_647, Math.max(1, timeoutMs)) : 4000;
  const roleConfigs = new Map();
  const getRole = (role) => {
    if (!roleConfigs.has(role)) roleConfigs.set(role, store.getRoleConfig?.(role) ?? { queue: [] });
    return roleConfigs.get(role);
  };
  const getCooldown = (id) => store.getActiveCooldown?.(id);
  const definitions = [
    ["daemon", "Daemon", () => checkDaemon(store, orchestrator, daemonInfo, secrets, signal)],
    ["clients", "Upstream clients", () => checkClients(store, daemonInfo.clientRegistry, signal)],
    ["roles", "Role queues", () => checkRoles(store, getRole, getCooldown)],
    ["engines", "Engines and API channels", () => checkEngines(store, orchestrator, getRole, getCooldown, signal, secrets)],
  ];
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve({ status: "warn", summary: "Check timed out.", remediation: "Retry and check filesystem responsiveness if this repeats." });
      controller.abort();
    }, limit);
  });
  const checks = await Promise.all(definitions.map(async ([id, label, check]) => ({
    id, label,
    ...await Promise.race([
      Promise.resolve().then(check).catch(() => ({
        status: id === "daemon" ? "fail" : "warn", summary: "Check could not read its diagnostic data.",
        remediation: "Check that the daemon data and configuration are accessible.",
      })),
      deadline,
    ]),
  }))).finally(() => clearTimeout(timer));
  const status = checks.some((check) => check.status === "fail") ? "fail"
    : checks.some((check) => check.status === "warn") ? "warn" : "ok";
  return {
    ok: status !== "fail", status, generatedAt, version: scrub(version, secrets), platform: process.platform,
    arch: process.arch, nodeVersion: process.version, checks,
  };
}

export function formatDoctorReport(report) {
  return [
    `A.stand Environment Doctor [${report.status.toUpperCase()}]`,
    ...report.checks.map(({ label, status, summary, remediation }) =>
      `- [${status.toUpperCase()}] ${label}: ${summary}${remediation ? ` ${remediation}` : ""}`),
  ].join("\n");
}
