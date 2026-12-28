/**
 * OpenCode needs no account for its free model tier (OpenCode Zen, e.g.
 * `opencode/deepseek-v4.1-flash-free`), so a bare install is already usable.
 *
 * These regressions pin the honest verdict end to end: the engine status, the provider
 * page zone, the role queue readiness and the doctor must all say "ready" — without
 * inventing a login session, an account identity or an account label.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { clearCliAccountCache, probeCliAccountInfo } from "../src/core/cli-profiles.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { createDashboardMethods } from "../src/core/orchestrator/dashboard.mjs";
import { detectEngines } from "../src/core/paths.mjs";
import { runEnvironmentDoctor } from "../src/core/doctor.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { modelReady } from "../src/desktop-ui/core/model-catalog.js";
import { setState } from "../src/desktop-ui/core/ui-state.js";

globalThis.window = { matchMedia: () => ({ matches: false }) };
const { renderProvidersPage } = await import("../src/desktop-ui/pages/providers/providers-view.js").finally(() => {
  delete globalThis.window;
});

const timeout = 20_000;

function put(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
const json = (file, contents) => put(file, JSON.stringify(contents));

function cli(binDir, name, code = 'console.log("fixture 1.0.0");') {
  const script = put(path.join(binDir, name + ".cjs"), code);
  if (process.platform === "win32") {
    return put(path.join(binDir, name + ".cmd"), '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n');
  }
  const command = put(path.join(binDir, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n');
  fs.chmodSync(command, 0o700);
  return command;
}

/** Isolated HOME/PATH so the real machine's OpenCode install never leaks into the verdict. */
async function fixture(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-opencode-free-"));
  const binDir = path.join(root, "bin");
  const home = path.join(root, "home");
  const local = path.join(home, "AppData", "Local");
  fs.mkdirSync(binDir);
  fs.mkdirSync(local, { recursive: true });
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: path.join(home, "AppData", "Roaming"),
    PATH: binDir, CODEX_HOME: undefined, DSH_HOME: undefined, GEMINI_CLI_HOME: undefined, QWEN_CODE_HOME: undefined,
    XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    apply(env);
    clearCliAccountCache();
    await task({ root, home, local, binDir });
  } finally {
    apply(saved);
    clearCliAccountCache();
    setState(null);
    // Windows can retain the isolated fixture process handles briefly after teardown.
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved),fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved),/^astand-opencode-free-[a-zA-Z0-9]{6}$/);
    await fs.promises.rm(resolved,{recursive:true,force:true,maxRetries:8,retryDelay:120});
    assert.equal(fs.existsSync(root),false);
  }
}

function articleBlocks(html, className) {
  return [...html.matchAll(new RegExp(`<article class="${className}"[^>]*>[\\s\\S]*?</article>`, "g"))].map((m) => m[0]);
}

async function dashboardState(root) {
  const store = new RelayStore(path.join(root, "store"));
  const context = {
    store, engines: { codex: { latestModels: [] }, "deepseek-harness": { latestModels: [] } },
    telemetry: { getSummary: () => ({}) }, cliModelProbes: new Map(), cliAccountProbes: new Map(),
    cliAccountSnapshots: new Map(), extensibleEngines: new Map(),
  };
  const publicModel = (id) => ({ id: "cli:" + id + ":public", isDefault: false });
  const ops = {
    getEngine: (id) => ({ listModels() { return this.latestModels; }, latestModels: [publicModel(id)], modelsFetchedAt: Date.now() }),
    runningJobs: () => [], recentJobs: () => [], interruptedJobs: () => [], emitStateChange() {},
  };
  const methods = createCliEnginesMethods(() => ops);
  for (const key of ["getCliAccountSnapshot", "startCliAccountProbe", "startCliModelProbe"]) {
    ops[key] = methods.private[key].bind(context);
  }
  context.invalidateCliCaches = methods.public.invalidateCliCaches;
  const dashboard = createDashboardMethods(() => ops).getDashboardState.bind(context);
  await dashboard(true);
  await Promise.all([...context.cliAccountProbes.values()]);
  return dashboard();
}

await test("OpenCode without any credential is ready for the free tier, everywhere", { timeout }, () => fixture(async ({ root, binDir }) => {
  cli(binDir, "opencode");
  cli(binDir, "gemini");

  const detected = detectEngines(true, path.join(root, "data"), [], { nonBlocking: true });
  assert.equal(detected.opencode.installed, true);
  assert.deepEqual(
    [detected.opencode.loggedIn, detected.opencode.noAuthRequired, detected.opencode.status],
    [false, true, "ready"],
  );
  // A CLI that really needs an account must not be dragged into the ready state.
  assert.deepEqual(
    [detected.gemini.loggedIn, detected.gemini.noAuthRequired, detected.gemini.status],
    [false, false, "unauthenticated"],
  );

  const state = await dashboardState(root);
  assert.equal(state.engines.opencode.status, "ready");
  assert.equal(state.engines.opencode.loggedIn, false, "a free-tier engine never claims a login session");
  assert.equal(state.cliAccounts.opencode.status, "ready");
  assert.equal(state.cliAccounts.opencode.loggedIn, false);
  assert.equal(state.cliAccounts.opencode.noAuthRequired, true);
  assert.equal(state.cliAccounts.opencode.accountLabel, "无需登录");
  assert.equal(state.cliAccounts.gemini.loggedIn, false);
  assert.equal(state.cliAccounts.gemini.noAuthRequired, undefined);

  setState(state);
  // Role queue readiness follows the same engine status.
  assert.equal(modelReady({ engine: "opencode" }), true);
  assert.equal(modelReady({ engine: "gemini" }), false);

  // The provider page must not park OpenCode in the "not signed in" zone.
  const html = renderProvidersPage();
  const signedCards = articleBlocks(html, "pv-card");
  const signedOutCards = articleBlocks(html, "pv-compact-card");
  assert.ok(signedCards.some((card) => card.includes("OpenCode")), "OpenCode renders as a usable card");
  assert.ok(!signedOutCards.some((card) => card.includes("OpenCode")), "OpenCode never renders as a signed-out card");
  assert.ok(signedOutCards.some((card) => card.includes("Gemini")), "a CLI that needs an account stays in the signed-out zone");
}));

await test("OpenCode keeps its original verdict once a real credential exists", { timeout }, () => fixture(async ({ home, binDir }) => {
  cli(binDir, "opencode");
  const data = path.join(home, ".local", "share", "opencode", "auth.json");

  const empty = await probeCliAccountInfo("opencode", { command: "opencode" }, "", {});
  assert.deepEqual([empty.loggedIn, empty.noAuthRequired, empty.status], [false, true, "ready"]);

  json(data, { provider: { type: "api", key: "fixture-credential" } });
  clearCliAccountCache("opencode");
  const apiKey = await probeCliAccountInfo("opencode", { command: "opencode" }, "", {});
  assert.deepEqual([apiKey.loggedIn, apiKey.localConfigOnly, apiKey.noAuthRequired, apiKey.status],
    [false, true, false, "local_config"]);

  json(data, { provider: { type: "oauth", refresh: "fixture-credential" } });
  clearCliAccountCache("opencode");
  const oauth = await probeCliAccountInfo("opencode", { command: "opencode" }, "", {});
  assert.deepEqual([oauth.loggedIn, oauth.localConfigOnly, oauth.noAuthRequired, oauth.status],
    [true, false, false, "ready"]);
}));

await test("The doctor stops reporting OpenCode as an unauthenticated CLI", { timeout }, () => fixture(async ({ root, binDir }) => {
  const binary = cli(binDir, "opencode");
  const model = { id: "cli-opencode-default", mode: "cli", engine: "opencode" };
  const store = {
    dataDir: root,
    settings: { enabled: true, models: [model] },
    getRoleConfig: () => ({ queue: [model] }),
    getActiveCooldown: () => null,
  };
  const report = await runEnvironmentDoctor({
    store,
    orchestrator: { doctorCliDetection: new Map([["opencode", { binaryPath: binary, command: "opencode", status: "ready" }]]) },
    daemonInfo: { host: "127.0.0.1", port: 43211, startedAt: new Date().toISOString() },
    version: "opencode-free-tier",
    timeoutMs: 2000,
  });
  const engines = report.checks.find((check) => check.id === "engines");
  assert.deepEqual(engines.details.cli, [{ id: "opencode", binaryFound: true, cachedStatus: "ready", activeCooldowns: 0 }]);
  assert.equal(engines.status, "ok");

  const unauthenticated = await runEnvironmentDoctor({
    store,
    orchestrator: { doctorCliDetection: new Map([["opencode", { binaryPath: binary, command: "opencode", status: "unauthenticated" }]]) },
    daemonInfo: { host: "127.0.0.1", port: 43211, startedAt: new Date().toISOString() },
    version: "opencode-free-tier",
    timeoutMs: 2000,
  });
  const flagged = unauthenticated.checks.find((check) => check.id === "engines");
  assert.equal(flagged.status, "warn");
}));
