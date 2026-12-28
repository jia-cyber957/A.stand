import { handleLazyState } from "./routes/lazy-state.mjs";
import { createSnapshotCache, extensionSummary, lightDashboard } from "./state-snapshot.mjs";
import { writeSse } from "./sse-writer.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { API_PROVIDERS, CLI_ENGINES_META, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, PLUGIN_VERSION } from "../core/constants.mjs";
import { CLIENT_PRESETS } from "../core/clients.mjs";
import { appendDaemonEvent } from "../core/diagnostics.mjs";
import {
  cancelAllCliLogins,
  getAllCliLoginStatuses,
} from "../core/cli-login.mjs";
import {
  cancelAllCliInstalls,
  releasePlatform,
} from "../core/cli-install.mjs";
import { createDesktopUpdater } from "./desktop-updater.mjs";
import { createMcpSessionHub } from "./mcp-sessions.mjs";
import {
  isAllowedHost,
  isAllowedOrigin,
  sendJson,
  splitPath,
  timingSafeEqualString,
} from "./http-util.mjs";
import { handleStateAndJobs } from "./routes/state-and-jobs.mjs";
import { handleDiagnostics } from "./routes/diagnostics.mjs";
import { handleClientsAndExtensions } from "./routes/clients-and-extensions.mjs";
import { handleSettingsAndChannels } from "./routes/settings-and-channels.mjs";
import { handleUpdates } from "./routes/updates.mjs";
import { handleCliAndProfiles } from "./routes/cli-and-profiles.mjs";
import { handleQuotasAndPlugins } from "./routes/quotas-and-plugins.mjs";
import { handleSystemPaths } from "./routes/system-paths.mjs";
import { handleUpstreamHosts } from "./routes/upstream-hosts.mjs";
import { resolveSystemPaths } from "./system-paths.mjs";
import { resolveBuildInfo } from "../core/build-info.mjs";

export { createDesktopUpdater } from "./desktop-updater.mjs";

const BROADCAST_THROTTLE_MS = 250;
const STATE_DOMAINS = ["jobs", "quotas", "settings", "clients", "extensions", "cli_install", "plugins"];
const INSTALL_KIND_EDITIONS = ["nsis", "standalone-zip", "portable-zip"];

/**
 * The installation flavour of the running daemon.
 * A supervised (packaged) daemon reports its edition; every other run is a dev checkout.
 */
export function resolveInstallKind(env = process.env) {
  const supervised = env.ASTAND_DESKTOP_SUPERVISED === "1" || env.ASTAND_TAURI_MANAGED === "1";
  const edition = env.ASTAND_INSTALL_KIND;
  return supervised && INSTALL_KIND_EDITIONS.includes(edition) ? edition : "dev";
}

function domainsForReason(reason) {
  if (reason === "orchestrator_state" || reason === "telemetry_cleared" || reason.startsWith("job_")) return ["jobs"];
  if (reason.startsWith("client_")) return ["clients"];
  if (reason.startsWith("extensions_")) return ["extensions"];
  if (reason.startsWith("plugins_")) return ["plugins"];
  if (reason === "quotas_updated") return ["quotas"];
  if (reason === "settings_changed") return ["settings", "quotas"];
  if (reason === "settings_updated") return ["settings"];
  if (reason === "model_cooldown") return ["settings"];
  if (reason.startsWith("cli_")) return ["cli_install"];
  return STATE_DOMAINS;
}

/**
 * Ordered route table. Every handler runs only after the origin check and the
 * UI token gate in handleApi(); a handler returning false falls through to the
 * next entry, and an unmatched request ends in 404.
 */
const ROUTE_HANDLERS = [
  handleSystemPaths,
  handleLazyState,
  handleStateAndJobs,
  handleDiagnostics,
  handleClientsAndExtensions,
  handleSettingsAndChannels,
  handleUpdates,
  handleCliAndProfiles,
  handleQuotasAndPlugins,
  handleUpstreamHosts,
];

/**
 * Local daemon HTTP surface:
 *   /mcp      Streamable HTTP MCP endpoint (per-client bearer token auth)
 *   /api/*    Local REST + SSE console API (uiToken protected)
 *   /         Static desktop UI
 */
export async function createDaemonHttpServer({
  store,
  telemetry,
  orchestrator,
  clientRegistry,
  extensionRegistry = null,
  plugins = null,
  quotas = null,
  shutdown,
  port = Number(process.env.ASTAND_PORT || DEFAULT_DAEMON_PORT),
  host = DEFAULT_DAEMON_HOST,
  uiToken,
  desktopHtmlPath,
  bridgeScript,
  rulesFile,
  skillsFile,
  version = PLUGIN_VERSION,
  buildInfo = null,
  detectEngines = null,
  mcpSessionOptions = null,
  upstreamHostOptions = null,
} = {}) {
  if (!store || !orchestrator || !clientRegistry) {
    throw new Error("createDaemonHttpServer requires store, orchestrator and clientRegistry");
  }
  const listenHost = DEFAULT_DAEMON_HOST; // Never bind a LAN/public interface.
  const resolvedUiToken = uiToken || crypto.randomBytes(24).toString("hex");
  const startedAt = new Date().toISOString();
  const htmlPath = desktopHtmlPath || path.resolve(process.cwd(), "dist", "desktop.html");
  let cachedDesktopHtml = null;
  let cachedDesktopHtmlMtimeMs = null;
  // Absolute local paths ride only on the controlled `GET /api/system/paths` route.
  const systemPaths = resolveSystemPaths({ dataDir: store.dataDir, desktopHtml: htmlPath,
    bridgeScript, rulesFile, skillsFile });

  const sseClients = new Set();
  let broadcastTimer = null;
  const pendingReasons = new Map();
  const snapshotCache = createSnapshotCache();
  const domainVersions = Object.fromEntries(STATE_DOMAINS.map((domain) => [domain, 0]));
  let stateRevision = 0;
  let actualPort = Number(port);
  let closed = false;
  let activeRequests = 0;
  const supervised = process.env.ASTAND_DESKTOP_SUPERVISED === "1" || process.env.ASTAND_TAURI_MANAGED === "1";
  const installKind = resolveInstallKind(process.env);
  const currentVersion = process.env.ASTAND_DESKTOP_VERSION || version;
  // Baked at bundle time; a dev checkout resolves it from package.json + git instead.
  const resolvedBuildInfo = buildInfo && typeof buildInfo === "object"
    ? buildInfo
    : resolveBuildInfo({ rootDir: process.cwd() });
  const platformKey = releasePlatform();
  const publicKey = process.env.ASTAND_UPDATE_PUBLIC_KEY;
  const updater = process.platform === "win32" && installKind === "nsis" && publicKey && platformKey
    ? createDesktopUpdater({
      publicKey, currentVersion, platformKey,
      tempDir: process.env.ASTAND_UPDATE_STAGING_ROOT || os.tmpdir(),
      async drain(signal) {
        const deadline = Date.now() + 60_000;
        const hasRunningJobs = () => [...orchestrator.jobs.values()].some((job) => job.status === "running");
        while (activeRequests || hasRunningJobs()) {
          if (Date.now() >= deadline) throw new Error("Active jobs are still running. Retry when they finish.");
          await delay(200, undefined, { signal });
        }
        if (!await cancelAllCliInstalls()) throw new Error("CLI installs are still stopping. Retry once they exit.");
      },
      handoff: (payload) => new Promise((resolve, reject) => {
        process.stdout.write(`ASTAND_UPDATE_READY ${JSON.stringify(payload)}\n`, (err) => err ? reject(err) : resolve());
      }),
    }) : null;

  const mcpUrl = () => `http://${listenHost}:${actualPort}/mcp`;
  const doctorOptions = () => ({
    version,
    daemonInfo: { host: listenHost, port: actualPort, startedAt, listening: !closed, clientRegistry, extraSecrets: [resolvedUiToken] },
  });

  const dirtyDomains = new Set();
  function broadcast(reason, additionalDomains = []) {
    if (closed) return;
    stateRevision++;
    const key = String(reason || "state_changed");
    if (!pendingReasons.has(key)) pendingReasons.set(key, new Set(domainsForReason(key)));
    for (const domain of additionalDomains) {
      if (Object.hasOwn(domainVersions, domain)) pendingReasons.get(key).add(domain);
    }
    // Advance each affected domain immediately, once per coalescing batch.
    for (const domain of pendingReasons.get(key)) {
      if (!dirtyDomains.has(domain)) { domainVersions[domain]++; dirtyDomains.add(domain); }
    }
    snapshotCache.invalidate();
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      const reasons = [...pendingReasons.keys()];
      const domains = [...new Set([...pendingReasons.values()].flatMap((set) => [...set]))];
      const quotaDomains = pendingReasons.get("quotas_updated");
      const settingsUpdated = pendingReasons.get("settings_updated");
      pendingReasons.clear();
      dirtyDomains.clear();
      const ts = Date.now();
      const events = [];
      const encode = (event, reason, reasons, domains) => `event: ${event}\ndata: ${JSON.stringify({
        reason, ts, reasons, domains,
        domainVersions: Object.fromEntries(domains.map((domain) => [domain, domainVersions[domain]])),
      })}\n\n`;
      if (quotaDomains) events.push(encode("quotas_updated", "quotas_updated", ["quotas_updated"], [...quotaDomains]));
      // Pricing/queue writes broadcast a dedicated `settings_updated` SSE event for the UI.
      if (settingsUpdated) {
        events.push(encode("settings_updated", "settings_updated", ["settings_updated"], [...settingsUpdated]));
      }
      const stateReasons = reasons.filter((reason) => reason !== "quotas_updated");
      if (stateReasons.length) events.push(encode("state_changed", stateReasons.join(","), reasons, domains));
      const payload = events.join("");
      for (const res of sseClients) {
        try {
          writeSse(res, payload);
        } catch {
          sseClients.delete(res);
        }
      }
    }, BROADCAST_THROTTLE_MS);
    broadcastTimer.unref?.();
  }

  const unsubscribeRegistry = clientRegistry.subscribe?.((evt) => broadcast(evt?.reason || "client_changed"));
  const unsubscribeOrchestrator = orchestrator.subscribe?.((evt) => broadcast(evt?.reason || "orchestrator_state"));

  function requireUiToken(req, url) {
    const headerToken = req.headers["x-astand-ui-token"];
    const queryToken = url.searchParams.get("uiToken") || "";
    const provided = typeof headerToken === "string" && headerToken ? headerToken : queryToken;
    if (!provided) return { ok: false, error: "Missing X-Astand-UI-Token" };
    if (!timingSafeEqualString(provided, resolvedUiToken)) return { ok: false, error: "Invalid UI token" };
    return { ok: true };
  }

  async function buildStatePayload(forceDetect, fetchRateLimits, attempt = 0) {
    // Retry a projection torn by an asynchronous probe/write. Never validate old
    // bytes with a 304 after a mutation that arrived while the projection built.
    const revision = stateRevision;
    const stateVersions = { ...domainVersions };
    dirtyDomains.clear();
    const rawDashboard = await orchestrator.getDashboardState(forceDetect, fetchRateLimits, undefined, { light: true });
    const dashboard = lightDashboard(rawDashboard);
    // The dashboard already read this very registry: reuse its summary instead of
    // building the full extension list a second time for counts nobody returns.
    const extensions = extensionRegistry && (extensionRegistry !== orchestrator.extensionRegistry || !rawDashboard?.extensions)
      ? extensionSummary(extensionRegistry.getPublicSummary?.() || extensionRegistry.getPublicState?.())
      : dashboard.extensions;
    if (revision !== stateRevision) {
      if (attempt >= 3) throw Object.assign(new Error("State is changing; retry snapshot"), { status: 503 });
      return buildStatePayload(false, false, attempt + 1);
    }
    return {
      version,
      buildInfo: resolvedBuildInfo,
      domainVersions: stateVersions,
      daemon: {
        host: listenHost,
        port: actualPort,
        // Loopback-only address of the running gateway. The daemon never binds a LAN/public
        // interface, so this projection can only ever contain 127.0.0.1 + the real port —
        // it is what the observability hub box renders, and it never carries credentials.
        loopbackAddress: `${listenHost}:${actualPort}`,
        mcpUrl: mcpUrl(),
        startedAt,
      },
      providers: API_PROVIDERS,
      cliEnginesMeta: CLI_ENGINES_META,
      ...dashboard,
      extensions,
      perf: (() => {
        const perf = orchestrator.getPerfSummary?.();
        if (!perf || Array.isArray(perf)) return null;
        const { recent, ...summary } = perf;
        return summary;
      })(),
      clients: clientRegistry.listPublic(),
      clientPresets: CLIENT_PRESETS,
      cliLogins: getAllCliLoginStatuses(),
    };
  }

  const dataDirHash = crypto.createHash("sha256").update(path.resolve(store.dataDir || "")).digest("hex").slice(0, 16);

  const logEvent = (type, detail = {}) => appendDaemonEvent(store.dataDir, { type, ...detail });

  const mcpHub = createMcpSessionHub({
    store,
    telemetry,
    orchestrator,
    clientRegistry,
    extensionRegistry,
    plugins,
    quotas,
    doctorOptions,
    broadcast,
    logEvent,
    ...(mcpSessionOptions || {}),
  });
  const { sessions } = mcpHub;

  const ctx = {
    store,
    telemetry,
    orchestrator,
    clientRegistry,
    extensionRegistry,
    plugins,
    quotas,
    shutdown,
    supervised,
    version,
    currentVersion,
    installKind,
    updater,
    resolvedUiToken,
    systemPaths,
    sseClients,
    broadcast,
    buildStatePayload,
    snapshotCache,
    getDomainVersions: () => ({ ...domainVersions }),
    doctorOptions,
    mcpUrl,
    // Optional engine-detection override. Production keeps the real detector; tests inject a
    // fixture so no route depends on which CLIs happen to be installed on the host.
    detectEngines: typeof detectEngines === "function" ? detectEngines : null,
    // Optional upstream-host probe override (homeDir / env / rules+skills sources) so route
    // integration tests never read or write the real %USERPROFILE%.
    upstreamHostOptions: upstreamHostOptions && typeof upstreamHostOptions === "object" ? upstreamHostOptions : null,
  };

  async function handleApi(req, res, url, segments) {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      sendJson(res, 403, { ok: false, error: "Origin not allowed" });
      return;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Astand-UI-Token, X-Astand-Token, Authorization, If-None-Match");
      res.setHeader("Access-Control-Expose-Headers", "ETag");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // /api/health stays unauthenticated so supervisors can probe liveness cheaply.
    if (req.method === "GET" && segments.length === 2 && segments[1] === "health") {
      sendJson(res, 200, { ok: true, version, buildInfo: resolvedBuildInfo, pid: process.pid, dataDirHash });
      return;
    }

    // Single authorization gate for the whole /api/* surface: no route handler
    // below is reachable without a valid UI token.
    const gate = requireUiToken(req, url);
    if (!gate.ok) {
      sendJson(res, 401, { ok: false, error: gate.error });
      return;
    }

    for (const handler of ROUTE_HANDLERS) {
      if (await handler(ctx, req, res, url, segments)) return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  }

  function serveDesktopHtml(req, res) {
    let html = "";
    try {
      const mtimeMs = fs.statSync(htmlPath).mtimeMs;
      if (cachedDesktopHtml !== null && cachedDesktopHtmlMtimeMs === mtimeMs) {
        html = cachedDesktopHtml;
      } else {
        html = fs.readFileSync(htmlPath, "utf8");
        cachedDesktopHtml = html;
        cachedDesktopHtmlMtimeMs = mtimeMs;
      }
    } catch {
      html =
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>A.stand</title>` +
        `<style>body{font-family:system-ui,sans-serif;background:#0b1120;color:#e2e8f0;padding:32px;line-height:1.6}` +
        `code{background:#1e293b;padding:2px 6px;border-radius:4px}</style></head><body>` +
        `<h1>A.stand daemon is running</h1>` +
        `<p>The desktop UI bundle was not found at <code>${htmlPath}</code>. Run <code>npm run build</code>.</p>` +
        `<p>MCP endpoint: <code>${mcpUrl()}</code></p>` +
        `</body></html>`;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(html),
      "Cache-Control": "no-store",
    });
    res.end(html);
  }

  const httpServer = http.createServer(async (req, res) => {
    let tracked = false;
    try {
      if (!isAllowedHost(req.headers.host)) {
        sendJson(res, 421, { ok: false, error: "Host header not allowed" });
        return;
      }
      const url = new URL(req.url || "/", `http://${listenHost}:${actualPort}`);
      const segments = splitPath(url.pathname);
      const mutating = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      if (mutating && url.pathname !== "/api/updates/install") {
        if (closed || ["ready_to_restart", "installing"].includes(updater?.status().phase)) {
          return sendJson(res, 503, { ok: false, error: "A.stand is preparing to restart" });
        }
        tracked = true;
        activeRequests++;
      }

      if (url.pathname === "/mcp") {
        await mcpHub.handleMcp(req, res, url);
        return;
      }
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url, segments);
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        serveDesktopHtml(req, res);
        return;
      }
      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      if (!res.headersSent) {
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        sendJson(res, status, { ok: false, error: err?.message || String(err) });
      } else {
        try {
          res.end();
        } catch {}
      }
    } finally {
      if (tracked) activeRequests--;
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, listenHost, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  actualPort = httpServer.address().port;
  const onSupervisorExit = () => process.emit("SIGTERM");
  if (supervised) {
    process.stdin.once("end", onSupervisorExit);
    process.stdin.resume();
  }

  async function close() {
    if (closed) return;
    closed = true;
    updater?.close();
    if (supervised) {
      process.stdin.off("end", onSupervisorExit);
      process.stdin.pause();
    }
    const listenerClosed = new Promise((resolve) => httpServer.close(() => resolve()));
    const quotaAndPluginWorkers = Promise.allSettled([plugins?.close(), quotas?.close()]);
    mcpHub.stopSweeper();
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    try {
      unsubscribeRegistry?.();
    } catch {}
    try {
      cancelAllCliLogins();
    } catch {}
    try {
      await cancelAllCliInstalls();
    } catch {}
    try {
      unsubscribeOrchestrator?.();
    } catch {}
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    for (const [sessionId, session] of [...sessions.entries()]) {
      sessions.delete(sessionId);
      try {
        await session.server?.close?.();
      } catch {}
      try {
        await session.transport?.close?.();
      } catch {}
    }
    // Force-close any lingering keep-alive sockets so `close()` cannot hang.
    try {
      httpServer.closeAllConnections?.();
    } catch {}
    await listenerClosed;
    await quotaAndPluginWorkers;
  }

  return {
    server: httpServer,
    host: listenHost,
    get port() {
      return actualPort;
    },
    mcpUrl,
    uiToken: resolvedUiToken,
    startedAt,
    broadcast,
    close,
    sessions,
    mcpSessions: mcpHub,
  };
}
