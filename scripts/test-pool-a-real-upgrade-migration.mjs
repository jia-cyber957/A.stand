// Pool A #53/#55 — legacy on-disk data -> latest packaged daemon upgrade gate.
//
// The packaged `dist/daemon.mjs` is the only artifact users actually upgrade into. This
// regression boots that exact bundle against a synthetic OLD data directory (no real
// credentials, no host absolute paths) and pins the four upgrade contracts that used to
// drift apart:
//
//   1. Old settings load without crashing or losing user state: the retired 5 built-in
//      strategies collapse onto the 3 canonical slots, a legacy `system` theme file stays
//      untouched, `cli-codex-default` migrates to its explicit canonical model id (models,
//      role queues, tiers and the per-CLI whitelist), and the account-level
//      `profileId: "default"` pin survives verbatim.
//   2. A historical Oracle entry that cannot enforce read-only (CodeBuddy) is preserved on
//      disk, while *adding* one through the write API is rejected with 400
//      role parity after upgrade, including legacy CodeBuddy pins.
//   3. Composite-key cooldown records survive the model-id rekey with their account scope,
//      manualOnly flag and tail sequence intact.
//   4. The read surfaces stay honest and bounded: `GET /api/state` is a light snapshot that
//      carries no local path and no full telemetry history, keeps a stable `ETag` and
//      answers `If-None-Match` with 304; `GET /api/system/paths` only accepts the header
//      token; sessions/jobs/telemetry/tray-summary/quotas all answer 200.
//
// The daemon runs with an empty HOME/APPDATA and a PATH without real CLIs so the test is
// hermetic/offline: nothing reads the developer's credentials and no CLI is probed.
//
// Run: node --test --test-timeout=150000 scripts/test-pool-a-real-upgrade-migration.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { isLegacyDefaultModelId } from "../src/core/store/model-refs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DAEMON = path.join(ROOT, "dist", "daemon.mjs");
const TIMEOUT = 150_000;
const START_TIMEOUT = 90_000;
const FIXED_AT = "2026-01-02T03:04:05.000Z";
const FAR_FUTURE_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z
const CUSTOM_STRATEGY = "custom-00000000-0000-4000-8000-000000000001";const CODEX_LEGACY = "cli-codex-default";
const CODEX_CANONICAL = "cli:codex:gpt-5-codex";
const CLAUDE_LEGACY = "cli:claude-code:default";
const CLAUDE_CANONICAL = "cli:claude-code:claude-opus-4-6";
const CODEBUDDY_HISTORICAL = "cli:codebuddy:cb-synthetic-flash";
const CODEBUDDY_NEW = "cli:codebuddy:cb-synthetic-glm";

let base = "";
let dataDir = "";
let child = null;
let port = 0;
let uiToken = "";
let stdout = "";
let stderr = "";

/* ------------------------------------------------------------------------------------------------
 * Synthetic OLD data directory (every value is invented; no real account, token or host path)
 * ---------------------------------------------------------------------------------------------- */

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function fixtureSettings() {
  const account = (id, label, isDefault, extra = {}) => ({
    id, label, enabled: true, isDefault, createdAt: FIXED_AT, ...extra,
  });
  const defaultAccount = account("default", "Default account", true);
  const tier = (T1, T2, T3) => ({ [CODEX_LEGACY]: T1, [CODEBUDDY_HISTORICAL]: T2, "custom-api-0001": T3 });
  return {
    version: 3,
    enabled: true,
    smartStrategies: [
      { id: "quality", name: "Quality first", prompt: "Prefer top-tier models.", builtin: true },
      { id: "ordered", name: "Queue order", prompt: "Follow the role queue.", builtin: true },
      { id: CUSTOM_STRATEGY, name: "Synthetic custom plan", description: "kept verbatim", prompt: "custom", builtin: false },
      { id: "economy", name: "Economy", prompt: "Prefer free quota.", builtin: true },
      { id: "balanced", name: "Balanced", prompt: "Routine workhorses.", builtin: true },
      { id: "speed", name: "Speed", prompt: "Prefer fast models.", builtin: true },
    ],
    activeStrategyId: "quality",
    strategyRevision: 41,
    lang: "zh",
    codexKeepOfficePlugins: false,
    allowHephaestusFullAccess: true,
    allowWorktreeParallelWrite: true,
    maxConcurrency: 3,
    silentCheckinMin: 3,
    longRunCheckinMin: 10,
    retentionDays: 30,
    autoFallbackOnLimit: true,
    asyncBackgroundMode: false,
    inspectorEnabled: false,
    inspectorModelId: "",
    usageMode: "effective",
    roles: {
      oracle: {
        modelId: CODEX_LEGACY,
        queue: [CODEX_LEGACY, CODEBUDDY_HISTORICAL, "custom-api-0001"],
        queueTiers: tier("T1", "T2", "T3"),
        queueAccounts: { [CODEX_LEGACY]: "default", [CODEBUDDY_HISTORICAL]: "profile-bravo" },
        selectionMode: "smart",
        effort: "high",
        customRules: "synthetic oracle rules",
      },
      hephaestus: {
        modelId: "cli:codex:gpt-synthetic-codex",
        queue: ["cli:codex:gpt-synthetic-codex", CLAUDE_LEGACY],
        queueTiers: { "cli:codex:gpt-synthetic-codex": "T2", [CLAUDE_LEGACY]: "T4" },
        queueAccounts: { [CLAUDE_LEGACY]: "default" },
        selectionMode: "smart",
        effort: "medium",
        customRules: "synthetic hephaestus rules",
      },
    },
    models: [
      { id: CODEX_LEGACY, name: "GPT (Codex)", mode: "cli", engine: "codex", modelName: "",
        providerId: "openai", baseUrl: "", builtin: true },
      { id: CLAUDE_LEGACY, name: "Claude (Claude Code)", mode: "cli", engine: "claude-code", modelName: "",
        providerId: "anthropic", baseUrl: "", builtin: true },
    ],
    channels: [{
      id: "channel-synthetic-0001",
      name: "synthetic.local",
      providerId: "custom",
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "custom-api-0001", modelName: "synthetic-model-1" }],
      createdAt: FIXED_AT,
      updatedAt: FIXED_AT,
    }],
    customCliEngines: [],
    cliModelWhitelist: {
      codex: [CODEX_LEGACY, CODEX_CANONICAL, "cli:codex:gpt-synthetic-codex"],
      codebuddy: [CODEBUDDY_HISTORICAL, CODEBUDDY_NEW],
      "claude-code": [CLAUDE_LEGACY],
    },
    cliAccountProfiles: {
      codex: [defaultAccount, account("profile-alpha", "Synthetic backup", false)],
      codebuddy: [defaultAccount, account("profile-bravo", "Synthetic second account", false)],
      "claude-code": [defaultAccount],
    },
    pricing: { defaultCacheMultiplier: 0.1, models: {} },
  };
}

function writeFixture(baseDir) {
  const dir = path.join(baseDir, "data");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "settings.json"), fixtureSettings());
  writeJson(path.join(dir, "cooldowns.json"), {
    items: {
      [`${CODEBUDDY_HISTORICAL}::codebuddy::profile-bravo`]: {
        modelId: CODEBUDDY_HISTORICAL,
        untilMs: FAR_FUTURE_MS,
        untilIso: "2100-01-01T00:00:00.000Z",
        tailSeq: 88,
        reason: "account_auth_failed",
        manualOnly: true,
        accountScope: "codebuddy::profile-bravo",
        updatedAt: FIXED_AT,
      },
      [`${CODEX_LEGACY}::codex::default`]: {
        modelId: CODEX_LEGACY,
        untilMs: FAR_FUTURE_MS,
        untilIso: "2100-01-01T00:00:00.000Z",
        tailSeq: 77,
        reason: "rate_limit_reached",
        manualOnly: false,
        accountScope: "codex::default",
        updatedAt: FIXED_AT,
      },
    },
    tailSeq: 88,
    accountRotation: {
      [CODEBUDDY_HISTORICAL]: { engine: "codebuddy", profileId: "profile-bravo" },
      [CODEX_LEGACY]: { engine: "codex", profileId: "default" },
    },
  });
  writeJson(path.join(dir, "clients.json"), {
    version: 1,
    clients: [
      { id: "synthetic-client-a", label: "Synthetic Editor", iconKey: "generic", enabled: true,
        status: "connected", transport: "http", totalCalls: 12, createdAt: FIXED_AT,
        lastSeenAt: FIXED_AT },
      { id: "synthetic-client-b", label: "Synthetic Shell", iconKey: "generic", enabled: true,
        status: "waiting", transport: null, totalCalls: 0, createdAt: FIXED_AT },
    ],
  });
  const recent = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  writeJson(path.join(dir, "sessions.json"), {
    records: {
      "synthetic-session-a": { sessionId: "synthetic-session-a", role: "oracle", slot: "default",
        title: "Synthetic review", engine: "codex", modelId: CODEX_CANONICAL, cwd: "synthetic/workspace-a",
        turns: 4, contextPct: 62, status: "completed", createdAt: recent, updatedAt: recent,
        lastActivityAt: recent, prompt: "must never reach /api/state" },
      "synthetic-session-b": { sessionId: "synthetic-session-b", role: "hephaestus", slot: "default",
        title: "Synthetic build", engine: "claude-code", modelId: CLAUDE_CANONICAL, cwd: "synthetic/workspace-b",
        turns: 2, contextPct: 20, status: "completed", createdAt: recent, updatedAt: recent,
        lastActivityAt: recent },
      "synthetic-session-c": { sessionId: "synthetic-session-c", role: "oracle", slot: "default",
        title: "Synthetic audit", engine: "codex", modelId: CODEX_CANONICAL, cwd: "synthetic/workspace-a",
        turns: 9, contextPct: 71, status: "running", createdAt: recent, updatedAt: recent,
        lastActivityAt: recent },
    },
  });
  const telemetry = [
    { ts: new Date(Date.now() - 20 * 60 * 1000).toISOString(), role: "oracle", engine: "codex",
      modelId: CODEX_CANONICAL, totalInputTokens: 1200, cachedInputTokens: 900, outputTokens: 140,
      cacheReported: true, hitRate: 75 },
    { ts: new Date(Date.now() - 10 * 60 * 1000).toISOString(), role: "hephaestus", engine: "claude-code",
      modelId: CLAUDE_CANONICAL, totalInputTokens: 2000, cachedInputTokens: 500, outputTokens: 320,
      cacheReported: true, hitRate: 25 },
  ];
  fs.writeFileSync(path.join(dir, "telemetry.jsonl"), telemetry.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(dir, "ui-theme.txt"), "system\n", "utf8");
  writeJson(path.join(dir, "extensions.json"), {
    version: 1,
    items: [{
      id: "ext_000000000001",
      kind: "skill",
      name: "Synthetic legacy skill",
      description: "kept across the upgrade",
      enabled: true,
      roles: ["oracle"],
      builtin: false,
      mountMode: "inject",
      sourcePath: "",
      managedPath: "",
      content: "Synthetic legacy skill body.",
      createdAt: FIXED_AT,
      updatedAt: FIXED_AT,
    }],
  });
  writeJson(path.join(dir, "quota-cache.json"), {
    version: 2,
    entries: [{
      snapshot: {
        source: "official_cli", provider: "codex", region: "default", profileId: "default",
        accountScope: "0123456789abcdef0123456789abcdef", status: "ok", stale: false,
        usageKnown: true, plan: "pro", observedAt: FIXED_AT,
        windows: [{ label: "5h", unit: "percent", remainingPercent: 80, usedPercent: 20 }],
      },
      savedAt: 1_767_000_000_000,
      credentialStamp: "abcdefabcdefabcdefabcdefabcdef12",
    }],
  });
  return dir;
}

/* ------------------------------------------------------------------------------------------------
 * Hermetic daemon lifecycle + HTTP helpers (never echoes the UI token)
 * ---------------------------------------------------------------------------------------------- */

function childEnv(home, appData, localAppData, emptyBin) {
  const env = { ...process.env };
  for (const key of ["ASTAND_WAIT_JOB_ACK", "ASTAND_TAURI_MANAGED", "ASTAND_UPDATE_PUBLIC_KEY",
    "ASTAND_UPDATE_STAGING_ROOT", "ASTAND_INSTALL_KIND", "ASTAND_DESKTOP_VERSION", "PLUGIN_DATA",
    "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DSH_HOME", "CODEX_HOME"]) {
    delete env[key];
  }
  const systemRoot = process.env.SystemRoot || "";
  const pathParts = [emptyBin, path.dirname(process.execPath)];
  if (process.platform === "win32" && systemRoot) {
    pathParts.push(path.join(systemRoot, "System32"), systemRoot);
  }
  return {
    ...env,
    ASTAND_DATA_DIR: dataDir,
    ASTAND_PORT: "0",
    ASTAND_DESKTOP_SUPERVISED: "0",
    ASTAND_DISABLE_AUTO_QUOTA: "1",
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    PATH: pathParts.join(path.delimiter),
  };
}

function startDaemon(env) {
  const proc = spawn(process.execPath, [DAEMON, "--port", "0", "--data-dir", dataDir, "--print-ready"], {
    cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon ready timeout (stderr tail: ${stderr.slice(-800)})`)), START_TIMEOUT);
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith("ASTAND_DAEMON_READY "));
      if (!line || ready.settled) return;
      ready.settled = true;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(line.slice("ASTAND_DAEMON_READY ".length)));
      } catch (error) {
        reject(new Error(`unreadable ready line: ${error.message}`));
      }
    });
    proc.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      if (!ready.settled) reject(new Error(`daemon exited early (code ${code}; stderr tail: ${stderr.slice(-800)})`));
    });
  });
  return { proc, ready };
}

function waitExit(proc, timeoutMs) {
  if (proc.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    proc.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function stopDaemon() {
  if (!child) return;
  const pid = child.pid;
  try { child.kill("SIGTERM"); } catch {}
  if (!await waitExit(child, 10_000) && pid) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 15_000, windowsHide: true });
    } else {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    await waitExit(child, 5_000);
  }
  child = null;
}

function request(pathname, { token = uiToken, headers = {}, method = "GET", body, timeout = 20_000 } = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { ...(token ? { "X-Astand-UI-Token": token } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeout),
  });
}

async function jsonOf(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`expected JSON (status ${response.status}); got ${text.slice(0, 200)}`);
  }
}

const samePath = (left, right) => {
  const a = path.resolve(String(left || ""));
  const b = path.resolve(String(right || ""));
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};

const readSettings = () => JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8"));
const readCooldowns = () => JSON.parse(fs.readFileSync(path.join(dataDir, "cooldowns.json"), "utf8"));

/* ------------------------------------------------------------------------------------------------
 * Suite
 * ---------------------------------------------------------------------------------------------- */

describe("packaged daemon upgrades legacy on-disk data", { timeout: TIMEOUT }, () => {
  before(async () => {
    assert.equal(fs.existsSync(DAEMON), true, "dist/daemon.mjs is missing — run `npm run build` first");
    base = fs.mkdtempSync(path.join(os.tmpdir(), "astand-upgrade-gate-"));
    const home = path.join(base, "home");
    const appData = path.join(base, "appdata");
    const localAppData = path.join(base, "localappdata");
    const emptyBin = path.join(base, "bin");
    for (const dir of [home, appData, localAppData, emptyBin]) fs.mkdirSync(dir, { recursive: true });
    dataDir = writeFixture(base);
    const started = startDaemon(childEnv(home, appData, localAppData, emptyBin));
    child = started.proc;
    const info = await started.ready;
    assert.equal(typeof info.port, "number");
    port = info.port;
    uiToken = String(info.uiToken || "");
    assert.equal(uiToken.length >= 32, true, "daemon must expose a real UI token to the supervisor");
  }, { timeout: TIMEOUT });

  after(async () => {
    try {
      await stopDaemon();
    } finally {
      try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); } catch {}
    }
    assert.equal(fs.existsSync(base), false, "temporary upgrade fixture must be fully deleted");
    assert.equal(child, null);
  }, { timeout: 60_000 });

  it("loads the old settings without crashing or dropping the synthetic account topology", async () => {
    const health = await request("/api/health", { token: "" });
    assert.equal(health.status, 200);
    assert.equal((await jsonOf(health)).ok, true);

    const settings = readSettings();
    assert.equal(settings.version, 3);
    assert.equal(settings.strategyRevision, 41);
    assert.equal(settings.roles.oracle.customRules, "synthetic oracle rules");
    assert.equal(settings.roles.hephaestus.customRules, "synthetic hephaestus rules");
    assert.equal(settings.channels.find((channel) => channel.id === "channel-synthetic-0001").name, "synthetic.local");
    assert.equal(settings.cliAccountProfiles.codex.some((profile) => profile.id === "profile-alpha"), true);
    assert.equal(settings.cliAccountProfiles.codebuddy.some((profile) => profile.id === "profile-bravo"), true);
    assert.equal(settings.cliAccountProfiles.codex.find((profile) => profile.id === "default").enabled, true);

    const publicSettings = await jsonOf(await request("/api/settings"));
    assert.equal(publicSettings.ok, true);
    assert.equal(publicSettings.settings.roles.oracle.queueTiers[CODEX_CANONICAL], "T1");
    assert.equal(fs.readFileSync(path.join(dataDir, "ui-theme.txt"), "utf8").trim(), "system",
      "a legacy `system` theme file must survive startup untouched");
    // `system` is a retired value: it is never persisted as a backend theme, only light/dark are.
    const legacyTheme = await request("/api/ui-theme", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: { theme: "system" },
    });
    await legacyTheme.text();
    assert.equal(legacyTheme.status, 400);
    assert.equal(fs.readFileSync(path.join(dataDir, "ui-theme.txt"), "utf8").trim(), "system");
    const darkTheme = await request("/api/ui-theme", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: { theme: "dark" },
    });
    assert.equal((await jsonOf(darkTheme)).theme, "dark");
    assert.equal(fs.readFileSync(path.join(dataDir, "ui-theme.txt"), "utf8").trim(), "dark");
  });

  it("collapses the retired 5 strategies onto the 3 canonical ids and keeps custom plans", () => {
    const settings = readSettings();
    const ids = settings.smartStrategies.map((strategy) => strategy.id);
    for (const retired of ["quality", "ordered", "economy", "speed"]) {
      assert.equal(ids.includes(retired), false, `retired strategy ${retired} must be gone`);
    }
    for (const canonical of ["max_quality", "balanced", "free_first"]) {
      assert.equal(ids.includes(canonical), true, `canonical strategy ${canonical} must exist`);
    }
    assert.equal(ids.includes(CUSTOM_STRATEGY), true, "custom strategies are never dropped");
    const custom = settings.smartStrategies.find((strategy) => strategy.id === CUSTOM_STRATEGY);
    assert.equal(custom.name, "Synthetic custom plan");
    assert.equal(custom.description, "kept verbatim");
    assert.equal(custom.builtin, false);
    assert.equal(settings.activeStrategyId, "max_quality", "legacy activeStrategyId quality -> max_quality");
    assert.equal(ids.includes(settings.activeStrategyId), true, "the active strategy must be re-saved");
  });

  it("migrates legacy *-default model ids everywhere while keeping the account-level default pin", () => {
    const settings = readSettings();
    assert.equal(settings.models.some((model) => isLegacyDefaultModelId(model.id)), false);
    assert.equal(settings.models.some((model) => model.id === CODEX_CANONICAL), true);
    assert.equal(settings.models.some((model) => model.id === CLAUDE_CANONICAL), true);
    assert.equal(settings.models.find((model) => model.id === CODEX_CANONICAL).modelName, "gpt-5-codex");

    assert.deepEqual(settings.cliModelWhitelist.codex, [CODEX_CANONICAL, "cli:codex:gpt-synthetic-codex"]);
    assert.deepEqual(settings.cliModelWhitelist["claude-code"], [CLAUDE_CANONICAL]);
    assert.deepEqual(settings.cliModelWhitelist.codebuddy, [CODEBUDDY_HISTORICAL, CODEBUDDY_NEW]);

    const oracle = settings.roles.oracle;
    assert.deepEqual(oracle.queue, [CODEX_CANONICAL, CODEBUDDY_HISTORICAL, "custom-api-0001"]);
    assert.equal(oracle.modelId, CODEX_CANONICAL);
    assert.equal(oracle.queueTiers[CODEX_CANONICAL], "T1", "the legacy tier follows the rekey");
    assert.equal(oracle.queueAccounts[CODEX_CANONICAL], "default", "account-level profileId default is preserved");
    assert.equal(oracle.queueAccounts[CODEBUDDY_HISTORICAL], "profile-bravo");
    assert.equal(oracle.queueTiers[CODEBUDDY_HISTORICAL], "T2");

    const hephaestus = settings.roles.hephaestus;
    assert.deepEqual(hephaestus.queue, ["cli:codex:gpt-synthetic-codex", CLAUDE_CANONICAL]);
    assert.equal(hephaestus.queueTiers[CLAUDE_CANONICAL], "T4");
    assert.equal(hephaestus.queueAccounts[CLAUDE_CANONICAL], "default");
  });

  it("keeps historical non-read-only Oracle entries on disk, and accepts adding another via the write API", async () => {
    const settings = readSettings();
    assert.equal(settings.roles.oracle.queue.includes(CODEBUDDY_HISTORICAL), true,
      "an entry persisted before the read-only rule must not be silently deleted");


    const response = await request("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: { roles: { oracle: { queue: [...settings.roles.oracle.queue, CODEBUDDY_NEW] } } },
    });
    assert.equal(response.status,200);
    const after = readSettings();
    assert.deepEqual(after.roles.oracle.queue,[...settings.roles.oracle.queue,CODEBUDDY_NEW]);
    assert.deepEqual(after.roles.oracle.queueAccounts,settings.roles.oracle.queueAccounts);
  });

  it("rekeys composite cooldown records without losing the account scope or manual flag", () => {
    const cooldowns = readCooldowns();
    const keys = Object.keys(cooldowns.items);
    assert.equal(keys.some((key) => key.includes(CODEX_LEGACY)), false);
    const codexKey = `${CODEX_CANONICAL}::codex::default`;
    assert.equal(keys.includes(codexKey), true);
    assert.equal(cooldowns.items[codexKey].modelId, CODEX_CANONICAL);
    assert.equal(cooldowns.items[codexKey].accountScope, "codex::default");
    assert.equal(cooldowns.items[codexKey].tailSeq, 77);
    assert.equal(cooldowns.items[codexKey].untilMs, FAR_FUTURE_MS);

    const buddyKey = `${CODEBUDDY_HISTORICAL}::codebuddy::profile-bravo`;
    assert.equal(keys.includes(buddyKey), true);
    assert.equal(cooldowns.items[buddyKey].accountScope, "codebuddy::profile-bravo");
    assert.equal(cooldowns.items[buddyKey].manualOnly, true);
    assert.equal(cooldowns.items[buddyKey].tailSeq, 88);

    assert.deepEqual(cooldowns.accountRotation[CODEX_CANONICAL], { engine: "codex", profileId: "default" });
    assert.deepEqual(cooldowns.accountRotation[CODEBUDDY_HISTORICAL],
      { engine: "codebuddy", profileId: "profile-bravo" });
    assert.equal(Object.hasOwn(cooldowns.accountRotation, CODEX_LEGACY), false);
  });

  it("serves a light /api/state with a stable ETag and a real 304", async (t) => {
    const coldStarted = Date.now();
    const cold = await request("/api/state", { timeout: 30_000 });
    const coldMs = Date.now() - coldStarted;
    assert.equal(cold.status, 200);
    assert.match(String(cold.headers.get("content-type") || ""), /application\/json/);
    const etag = cold.headers.get("etag");
    assert.equal(typeof etag, "string");
    assert.match(etag, /^"[a-f0-9]{64}"$/);
    const body = await cold.text();
    const state = JSON.parse(body);
    assert.equal(Buffer.byteLength(body) < 2 * 1024 * 1024, true, "the light snapshot must stay bounded");
    assert.equal(Object.hasOwn(state, "dataDir"), false);
    for (const key of ["bridgeScript", "rulesFile", "skillsFile"]) {
      assert.equal(Object.hasOwn(state.daemon || {}, key), false, `daemon.${key} must not ride in /api/state`);
    }
    for (const key of ["telemetry", "sessions", "recentJobs", "receipts"]) {
      assert.equal(Object.hasOwn(state, key), false, `full ${key} history must stay out of /api/state`);
    }
    const normalized = body.replaceAll("\\", "/").toLowerCase();
    assert.equal(normalized.includes(path.resolve(dataDir).replaceAll("\\", "/").toLowerCase()), false,
      "the data directory must never leak through /api/state");
    assert.equal(body.includes("must never reach /api/state"), false,
      "session prompt bodies must never ride in the light snapshot");
    assert.equal(body.includes("totalInputTokens"), false,
      "the full telemetry history must not ride in the light snapshot");
    assert.equal(state.daemon.loopbackAddress, `127.0.0.1:${port}`);
    assert.equal(state.extensions.counts.total, 1, "the synthetic legacy skill survives the upgrade");
    assert.equal(state.clients.length, 2);
    const anonymous = await request("/api/state", { token: "" });
    assert.equal(anonymous.status, 401);
    await anonymous.text();

    const hotStarted = Date.now();
    const hot = await request("/api/state", { timeout: 30_000 });
    const hotMs = Date.now() - hotStarted;
    assert.equal(hot.status, 200);
    await hot.text();
    const hotEtag = hot.headers.get("etag");
    assert.equal(typeof hotEtag, "string");
    const notModified = await request("/api/state", {
      headers: { "If-None-Match": hotEtag },
      timeout: 30_000,
    });
    assert.equal(notModified.status, 304, "a matching If-None-Match must yield 304");
    assert.equal((await notModified.text()).length, 0);
    t.diagnostic(`/api/state cold=${coldMs}ms hot=${hotMs}ms bytes=${Buffer.byteLength(body)}`);
  });

  it("gates /api/system/paths behind the header token and reports the isolated dataDir", async () => {
    const noToken = await request("/api/system/paths", { token: "" });
    assert.equal(noToken.status, 401);
    await noToken.text();
    const queryToken = await request(`/api/system/paths?uiToken=${encodeURIComponent(uiToken)}`, { token: "" });
    assert.equal(queryToken.status, 401, "a URL-borne token must never unlock the filesystem map");
    await queryToken.text();
    const allowed = await request("/api/system/paths");
    assert.equal(allowed.status, 200);
    assert.match(String(allowed.headers.get("cache-control") || ""), /no-store/);
    const payload = await jsonOf(allowed);
    assert.equal(payload.ok, true);
    assert.equal(samePath(payload.paths.dataDir, dataDir), true);
    for (const key of ["bridgeScript", "rulesFile", "skillsFile"]) {
      assert.equal(typeof payload.paths[key], "string");
    }
  });

  it("serves the paginated read surfaces with honest shapes", async () => {
    const sessions = await jsonOf(await request("/api/sessions?limit=2&offset=0"));
    assert.equal(sessions.ok, true);
    assert.equal(sessions.total, 3);
    assert.equal(sessions.limit, 2);
    assert.equal(sessions.offset, 0);
    assert.equal(sessions.hasMore, true);
    assert.equal(sessions.items.length, 2);
    const pageTwo = await jsonOf(await request("/api/sessions?limit=2&offset=2"));
    assert.equal(pageTwo.items.length, 1);
    assert.equal(pageTwo.hasMore, false);
    for (const item of sessions.items) {
      assert.equal(typeof item.sessionId, "string");
      assert.equal(Object.hasOwn(item, "prompt"), false, "prompt bodies never ride in the session list");
    }

    const jobs = await jsonOf(await request("/api/jobs?limit=5&offset=0"));
    assert.equal(jobs.ok, true);
    assert.equal(Array.isArray(jobs.items), true);
    assert.equal(typeof jobs.hasMore, "boolean");

    const telemetry = await jsonOf(await request("/api/telemetry"));
    assert.equal(Array.isArray(telemetry.recent), true);
    assert.equal(Array.isArray(telemetry.chartPoints), true);
    assert.equal(telemetry.totalTurns, 2);

    const tray = await jsonOf(await request("/api/tray-summary"));
    assert.equal(typeof tray.activeCount, "number");
    assert.equal(Array.isArray(tray.activeJobs), true);
    assert.equal(Array.isArray(tray.quotaItems), true);

    const quotas = await jsonOf(await request("/api/quotas"));
    assert.equal(quotas.ok, true);
    assert.equal(Array.isArray(quotas.official), true);
    assert.equal(Array.isArray(quotas.items), true);
    assert.equal(Array.isArray(quotas.plugins), true);
  });

  it("stops the packaged daemon without leaving a process behind", async () => {
    const pid = child.pid;
    await stopDaemon();
    assert.equal(pidAlive(pid), false, "the daemon process must be gone");
    assert.equal(child, null);
  });
});
