import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, PLUGIN_VERSION } from "../core/constants.mjs";
import { cancelAllCliInstalls } from "../core/cli-install.mjs";
import { shutdownCliUpgradeManagers } from "../core/cli-install/upgrade-manager.mjs";
import { waitForJobAck } from "./job-ack.mjs";
import { ClientRegistry } from "../core/clients.mjs";
import { appendDaemonEvent } from "../core/diagnostics.mjs";
import { ExtensionRegistry } from "../core/extensions.mjs";
import { RelayOrchestrator } from "../core/orchestrator.mjs";
import { RelayStore } from "../core/store.mjs";
import { TelemetryLogger } from "../core/telemetry.mjs";
import { createDaemonHttpServer } from "./http-server.mjs";
import { openExternalUrl } from "../core/cli-login.mjs";
import { PluginRegistry } from "../core/plugins/index.mjs";
import { QuotaCacheStore } from "../core/quotas/cache-store.mjs";
import { QuotaRegistry } from "../core/quotas/registry.mjs";
import { QuotaScheduler } from "../core/quotas/scheduler.mjs";
import { receiveClaudeStatusLine } from "../core/store/claude-statusline.mjs";
import { runCodexQuotaWorker } from "../core/quotas/providers/codex.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Works both when run from bundled dist/daemon.mjs (__dirname IS dist/) and from src/daemon/index.mjs.
const DIST_DIR =
  path.basename(__dirname) === "dist" ||
  fs.existsSync(path.join(__dirname, "desktop.html")) ||
  fs.existsSync(path.join(__dirname, "stdio-bridge.mjs"))
    ? __dirname
    : path.resolve(__dirname, "..", "..", "dist");
const UPGRADE_DRAIN_TIMEOUT_MS = 8_000;

export function parseDaemonArgs(argv = []) {
  const opts = { port: null, dataDir: "", desktopHtml: "", printReady: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" && argv[i + 1] !== undefined) opts.port = Number(argv[++i]);
    else if (arg.startsWith("--port=")) opts.port = Number(arg.slice("--port=".length));
    else if (arg === "--data-dir" && argv[i + 1] !== undefined) opts.dataDir = argv[++i];
    else if (arg.startsWith("--data-dir=")) opts.dataDir = arg.slice("--data-dir=".length);
    else if (arg === "--desktop-html" && argv[i + 1] !== undefined) opts.desktopHtml = argv[++i];
    else if (arg.startsWith("--desktop-html=")) opts.desktopHtml = arg.slice("--desktop-html=".length);
    else if (arg === "--print-ready") opts.printReady = true;
  }
  return opts;
}

export function resolvePort(cliPort) {
  // An explicit --port always wins (including 0 for an ephemeral test port).
  const raw = cliPort !== null && cliPort !== undefined && Number.isFinite(cliPort)
    ? Number(cliPort)
    : Number(process.env.ASTAND_PORT || DEFAULT_DAEMON_PORT);
  if (!Number.isInteger(raw) || raw < 0 || raw > 65535) return DEFAULT_DAEMON_PORT;
  return raw;
}

function resolveDataDir(cliDataDir) {
  return path.resolve(
    cliDataDir || process.env.ASTAND_DATA_DIR || process.env.PLUGIN_DATA || path.join(os.homedir(), ".astand")
  );
}

function readDaemonFile(daemonFile) {
  try {
    return JSON.parse(fs.readFileSync(daemonFile, "utf8"));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function healthResponds(port, expectedDataDirHash) {
  if (!Number.isInteger(port) || port <= 0) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const res = await fetch(`http://${DEFAULT_DAEMON_HOST}:${port}/api/health`, { signal: controller.signal });
    if (!res.ok) return false;
    const body = await res.json();
    if (body?.ok !== true) return false;
    if (expectedDataDirHash && body.dataDirHash && body.dataDirHash !== expectedDataDirHash) return false;
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function acquireStartupLock(lockFile) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      try {
        const st = fs.statSync(lockFile);
        const raw = readDaemonFile(lockFile);
        const stale = Date.now() - st.mtimeMs > 30_000 || (raw?.pid && !isPidAlive(raw.pid));
        if (stale) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {}
      return false;
    }
  }
  return false;
}

function writeDaemonFile(daemonFile, info) {
  fs.mkdirSync(path.dirname(daemonFile), { recursive: true });
  const tmp = `${daemonFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, daemonFile);
}

/**
 * `pid` + `reused` let the desktop shell tell a daemon it owns (inside its Job Object) from
 * a pre-existing daemon this process merely handed off to — never report the latter as managed.
 */
function emitReady(info, { reused = false } = {}) {
  process.stdout.write(
    `ASTAND_DAEMON_READY ${JSON.stringify({
      host: info.host,
      port: info.port,
      uiToken: info.uiToken,
      mcpUrl: info.mcpUrl,
      pid: Number(info.pid) || null,
      reused: Boolean(reused),
    })}\n`
  );
}

export { waitForJobAck };

async function main({ autoRefresh = true } = {}) {
  const cli = parseDaemonArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(cli.dataDir);
  fs.mkdirSync(dataDir, { recursive: true });
  const daemonFile = path.join(dataDir, "daemon.json");
  const lockFile = path.join(dataDir, "daemon.lock");
  const expectedDataDirHash = crypto.createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 16);

  // Brief retry if another instance is mid-startup to avoid TOCTOU double-bind.
  let locked = acquireStartupLock(lockFile);
  for (let i = 0; !locked && i < 15; i++) {
    await new Promise((r) => setTimeout(r, 150));
    locked = acquireStartupLock(lockFile);
  }

  let handle;
  try {
    // Single-instance guard: reuse a live daemon owning the same dataDir instead of clobbering it.
    const existing = readDaemonFile(daemonFile);
    if (
      existing &&
      isPidAlive(existing.pid) &&
      existing.pid !== process.pid &&
      (await healthResponds(existing.port, expectedDataDirHash))
    ) {
      appendDaemonEvent(dataDir, { type: "daemon_reuse", existingPid: existing.pid, port: existing.port });
      if (cli.printReady) emitReady(existing, { reused: true });
      return 0;
    }

    const store = new RelayStore(dataDir);
    const telemetry = new TelemetryLogger(dataDir);
    const extensionRegistry = new ExtensionRegistry(dataDir);
    const orchestrator = new RelayOrchestrator(store, telemetry, { extensionRegistry });
    const clientRegistry = new ClientRegistry(store, dataDir);
    const cacheStore = new QuotaCacheStore(dataDir);
    await cacheStore.load();
    const env = { ...process.env };
    const notifyQuotas = () => handle?.broadcast("quotas_updated");
    const plugins = new PluginRegistry(dataDir, { cacheStore, doubaoStore: store, doubaoEnv: env,
      bundledDir: path.join(path.dirname(__filename), "plugins"),
      creditProfiles: () => store.getCliAccountProfiles("minimax").filter(p => p.enabled !== false)
        .map(p => ({ id: p.id, label: p.label, home: p.id === "default" ? os.homedir() :
          path.join(dataDir, "cli-profiles", "minimax", p.id) })),
      openBrowser: openExternalUrl,
      onQuotaChange(id) {
        handle?.broadcast("quotas_updated", ["plugins"]);
        if (id) quotaScheduler.observePlugin(id);
      } });
    const quotas = new QuotaRegistry({
      cacheStore, onChange(target) {
        notifyQuotas();
        if (target) quotaScheduler.observeOfficial(target);
      },
      context: { dataDir, store, env, daemonScript: __filename, codexEngine: orchestrator.engines.codex },
    });
    const quotaScheduler = new QuotaScheduler({ store, quotas, plugins, env, autoRefresh });
    orchestrator.quotaScheduler = quotaScheduler;
    await plugins.ready().catch(() => {});

    orchestrator.attachQuotaRegistry(quotas);
    let shuttingDown = false;
    handle = await createDaemonHttpServer({
      store,
      telemetry,
      orchestrator,
      clientRegistry,
      extensionRegistry,
      plugins,
      quotas,
      shutdown,
      port: resolvePort(cli.port),
      uiToken: crypto.randomBytes(24).toString("hex"),
      desktopHtmlPath: cli.desktopHtml
        ? path.resolve(cli.desktopHtml)
        : path.join(DIST_DIR, "desktop.html"),
      bridgeScript: path.join(DIST_DIR, "stdio-bridge.mjs"),
      rulesFile: fs.existsSync(path.join(DIST_DIR, "plugin", "rules", "AGENTS.md"))
        ? path.join(DIST_DIR, "plugin", "rules", "AGENTS.md")
        : path.resolve(DIST_DIR, "..", "plugin", "rules", "AGENTS.md"),
      skillsFile: fs.existsSync(path.join(DIST_DIR, "plugin", "skills", "agent-relay", "SKILL.md"))
        ? path.join(DIST_DIR, "plugin", "skills", "agent-relay", "SKILL.md")
        : path.resolve(DIST_DIR, "..", "plugin", "skills", "agent-relay", "SKILL.md"),
      version: PLUGIN_VERSION,
    });

    const info = {
      pid: process.pid,
      host: handle.host,
      port: handle.port,
      mcpUrl: handle.mcpUrl(),
      uiToken: handle.uiToken,
      startedAt: handle.startedAt,
      version: PLUGIN_VERSION,
    };
    writeDaemonFile(daemonFile, info);
    appendDaemonEvent(dataDir, {
      type: "daemon_start",
      version: PLUGIN_VERSION,
      pid: process.pid,
      port: handle.port,
      node: process.version,
      platform: process.platform,
    });
    if (cli.printReady) emitReady(info);
    quotaScheduler.start();

    async function shutdown(code = 0) {
      if (shuttingDown) return;
      shuttingDown = true;
      quotaScheduler.close();
      // Drain queued/running CLI upgrades first so no npm tree outlives (or races) the shutdown.
      let upgrades;
      try {
        upgrades = await shutdownCliUpgradeManagers(UPGRADE_DRAIN_TIMEOUT_MS);
      } catch (err) {
        upgrades = { ok: false, errors: [err?.message || String(err)] };
      }
      if (!upgrades.ok) {
        appendDaemonEvent(dataDir, { type: "cli_upgrade_drain_failed", errors: upgrades.errors });
        code ||= 1;
      }
      const [installs, server, engines] = await Promise.allSettled([
        cancelAllCliInstalls(), handle.close(), orchestrator.shutdown(),
      ]);
      await cacheStore.flush();
      if (installs.status !== "fulfilled" || !installs.value ||
          server.status !== "fulfilled" || engines.status !== "fulfilled" || !engines.value.ok) {
        code ||= 1;
      }
      appendDaemonEvent(dataDir, { type: "daemon_shutdown", pid: process.pid, code });
      // Only remove daemon.json when this process still owns it.
      try {
        const current = readDaemonFile(daemonFile);
        if (current && Number(current.pid) === process.pid) fs.rmSync(daemonFile, { force: true });
      } catch {}
      process.exit(code);
    }

    process.on("SIGINT", () => void shutdown(0));
    process.on("SIGTERM", () => void shutdown(0));
  } finally {
    if (locked) {
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {}
    }
  }
  return new Promise(() => {});
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (invokedDirectly && process.argv[2] === "--quota-claude-statusline") {
  try {
    const dir = resolveDataDir(parseDaemonArgs(process.argv.slice(3)).dataDir);
    await receiveClaudeStatusLine(process.stdin, dir, os.homedir(), process.env);
  } catch { process.exitCode = 1; } // stdin can contain private context; do not echo it
} else if (invokedDirectly && process.argv[2] === "--quota-codex-worker") {
  try {
    const quota = await runCodexQuotaWorker();
    process.stdout.write(JSON.stringify(quota), () => process.exit(0));
  } catch {
    process.exitCode = 1;
  }
} else if (invokedDirectly) {
  // Must stay the first thing the daemon does: no child or background task before the ACK.
  const ack = await waitForJobAck();
  if (ack.eof) process.exit(0);
  if (ack.waited && !ack.managed) {
    process.stderr.write(`A.stand daemon: not managed by a Job Object (${ack.timedOut ? "ACK timeout" : ack.line || "no ACK"})\n`);
  }
  main()
    .then((code) => {
      if (typeof code === "number") process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`A.stand daemon failed: ${err?.stack || err?.message || String(err)}\n`);
      process.exit(1);
    });
}

export { main };
