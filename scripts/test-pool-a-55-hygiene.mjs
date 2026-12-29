// Pool A #55 backend/Rust hygiene guard.
//
// Pins four contracts that used to drift apart:
//   1. MiniMax parent (`mmx` OAuth) and child (`mcode`) token expiry share ONE verdict:
//      an expired session with no refresh path is never replayed upstream, a refreshable
//      parent delegates to its own CLI, and the pure parse helpers stay pure.
//   2. The ordinary `/api/state` projection no longer carries this machine's absolute
//      paths; they are served by the strictly gated `GET /api/system/paths` instead.
//   3. `127.0.0.1:3426` has exactly one source of truth (`src/core/constants.mjs`).
//   4. The login side terminates through the verifiable descendant-checking kill helper
//      shared with `src/engines/base.mjs`, never through a bare `taskkill`.
// Plus the structural budget: the five oversized backend/Rust files stay <= 500 lines and
// `src/**` keeps zero import cycles.
//
// Run: node --test --test-timeout=120000 scripts/test-pool-a-55-hygiene.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT, DEFAULT_DAEMON_URL } from "../src/core/constants.mjs";
import { killProcessTree } from "../src/core/cli-login/browser.mjs";
import { killProcessTree as sharedKillProcessTree } from "../src/core/process-tree.mjs";
import { PluginRegistry } from "../src/core/plugins/index.mjs";
import { parseCodexQuota } from "../src/core/quotas/providers/codex.mjs";
import {
  MINIMAX_TOKEN_EXPIRED_ERROR,
  miniMaxCredentialVerdict,
  parseMiniMaxUsage,
  readMiniMaxQuota,
  resolveMiniMaxCredential,
} from "../src/core/quotas/providers/minimax.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT = 30_000;

const tempHome = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-pool-a-55-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
};
const readJson = async (file) => {
  try { return JSON.parse(await fs.promises.readFile(file, "utf8")); } catch { return null; }
};
const mmxConfigPath = (home) => path.join(home, ".mmx", "config.json");
const mcodeAuthPath = (home, region) => path.join(home, ".minimax", "auth", "prod", region, "mcode-public", "auth.json");
const mcodeRecord = (token, expiresAtMs) => ({ accessToken: token, expiresAtMs, tokenType: "Bearer" });
const later = () => Date.now() + 120_000;
const earlier = () => Date.now() - 120_000;
const codingPlanOk = () => ({ response: { status: 200, ok: true }, json: {
  model_remains: [{ model_name: "MiniMax-M2.5", current_interval_remaining_percent: 55 }],
} });
const readSource = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const lineCount = (rel) => readSource(rel).split(/\r?\n/).length;

/* ------------------------------------------------------------------------------------------------
 * 1. MiniMax parent / child token expiry
 * ---------------------------------------------------------------------------------------------- */

test("MiniMax: parent (mmx) and child (mcode) expiry share one verdict — dead sessions are never replayed", { timeout: TIMEOUT }, async (t) => {
  const home = tempHome(t);
  // Parent: expired OAuth token WITH a refresh token. Only its own CLI may rotate it.
  writeJson(mmxConfigPath(home), { oauth: { access_token: "mmx-dead", refresh_token: "mmx-refresh",
    expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  const parent = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(parent.source, "mmx");
  assert.equal(parent.expired, true);
  assert.equal(parent.refreshable, true);

  // Child: expired mcode record — there is no refresh path at all.
  const childHome = tempHome(t);
  writeJson(mcodeAuthPath(childHome, "cn"), { records: { "mcode.cn": mcodeRecord("mcode-dead", earlier()) } });
  const child = await resolveMiniMaxCredential({ home: childHome, env: {}, readJson });
  assert.equal(child.source, "mcode");
  assert.equal(child.expired, true);

  // The single verdict: the SAME function decides for both sessions.
  const parentVerdict = miniMaxCredentialVerdict(parent);
  const childVerdict = miniMaxCredentialVerdict(child);
  assert.equal(parentVerdict.expired, true);
  assert.equal(parentVerdict.replayable, false, "an expired parent token is never sent upstream by A.stand");
  assert.equal(parentVerdict.refreshViaCli, true, "a refreshable parent delegates to the mmx CLI");
  assert.equal(parentVerdict.deadEnd, false);
  assert.equal(childVerdict.expired, true);
  assert.equal(childVerdict.replayable, false);
  assert.equal(childVerdict.refreshViaCli, false);
  assert.equal(childVerdict.deadEnd, true);
  assert.equal(childVerdict.error, MINIMAX_TOKEN_EXPIRED_ERROR);

  // A dead token with no refresh path is the same terminal state for both sources.
  assert.equal(MINIMAX_TOKEN_EXPIRED_ERROR, "mmx_token_expired");
  const deadParentVerdict = miniMaxCredentialVerdict({ source: "mmx", token: "x", expiresAt: earlier() });
  assert.deepEqual(
    { expired: deadParentVerdict.expired, deadEnd: deadParentVerdict.deadEnd, error: deadParentVerdict.error },
    { expired: childVerdict.expired, deadEnd: childVerdict.deadEnd, error: childVerdict.error },
    "parent and child must classify an unrecoverable expiry identically",
  );

  // Behaviour: the refreshable parent runs its CLI and never HTTP-replays the dead token.
  let parentFetches = 0;
  let parentRuns = 0;
  const parentResult = await readMiniMaxQuota({ home, env: {}, readJson, parseJson: (text) => JSON.parse(text),
    run: async () => { parentRuns++; return JSON.stringify({ model_remains: [
      { model_name: "MiniMax-M2.5", current_interval_remaining_percent: 44 },
    ] }); },
    fetchJson: async () => { parentFetches++; return codingPlanOk(); },
  });
  assert.equal(parentRuns, 1, "a refreshable parent goes through `mmx quota`");
  assert.equal(parentFetches, 0, "the expired parent bearer token is never replayed");
  assert.equal(parentResult.windows[0].remainingPercent, 44);

  // Behaviour: the dead child is reported as expired without any upstream request.
  let childFetches = 0;
  const childResult = await readMiniMaxQuota({ home: childHome, env: {}, readJson,
    run: async () => { throw new Error("mmx must not run for an mcode-only home"); },
    fetchJson: async () => { childFetches++; return codingPlanOk(); },
  });
  assert.deepEqual(childResult, { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED_ERROR });
  assert.equal(childFetches, 0, "an expired unrefreshed mcode token is never replayed");
});

test("MiniMax: an expired parent WITHOUT a refresh token is terminal and silent", { timeout: TIMEOUT }, async (t) => {
  const home = tempHome(t);
  writeJson(mmxConfigPath(home), { oauth: { access_token: "mmx-dead", expires_at: "2020-01-01T00:00:00Z" }, region: "cn" });
  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  assert.equal(resolved.source, "mmx");
  assert.equal(resolved.refreshable, false);
  const verdict = miniMaxCredentialVerdict(resolved);
  assert.equal(verdict.deadEnd, true);
  assert.equal(verdict.replayable, false);

  let runs = 0;
  let fetches = 0;
  const result = await readMiniMaxQuota({ home, env: {}, readJson,
    run: async () => { runs++; return "{}"; },
    fetchJson: async () => { fetches++; return codingPlanOk(); },
  });
  assert.deepEqual(result, { status: "unauthenticated", error: MINIMAX_TOKEN_EXPIRED_ERROR });
  assert.equal(runs, 0, "the mmx CLI is not asked to revive a session it cannot refresh");
  assert.equal(fetches, 0);
});

test("MiniMax: a live mcode session is replayable and reaches the coding-plan endpoint", { timeout: TIMEOUT }, async (t) => {
  const home = tempHome(t);
  writeJson(mcodeAuthPath(home, "cn"), { records: { "mcode.cn": mcodeRecord("mcode-live", later()) } });
  const resolved = await resolveMiniMaxCredential({ home, env: {}, readJson });
  const verdict = miniMaxCredentialVerdict(resolved);
  assert.equal(verdict.replayable, true);
  assert.equal(verdict.deadEnd, false);
  assert.equal(verdict.refreshViaCli, false);

  const calls = [];
  const snapshot = await readMiniMaxQuota({ home, env: {}, readJson,
    fetchJson: async (url, options) => { calls.push({ url, options }); return codingPlanOk(); },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, "Bearer mcode-live");
  assert.equal(snapshot.windows[0].remainingPercent, 55);
});

test("MiniMax/Codex: the pure parse helpers stay pure and deterministic", { timeout: TIMEOUT }, () => {
  const minimax = { model_remains: [
    { model_name: "MiniMax-M2.5", current_interval_remaining_percent: 70, current_weekly_remaining_percent: 30 },
  ] };
  const minimaxCopy = JSON.parse(JSON.stringify(minimax));
  const first = parseMiniMaxUsage(minimax);
  assert.deepEqual(parseMiniMaxUsage(minimax), first);
  assert.deepEqual(minimax, minimaxCopy, "parseMiniMaxUsage must not mutate its input");
  assert.deepEqual(first.windows.map((window) => window.remainingPercent), [70, 30]);

  const codex = { primary: { usedPercent: 60, remainingPercent: 40 }, secondary: null,
    planType: "pro", fetchedAtMs: Date.now() };
  const codexCopy = JSON.parse(JSON.stringify(codex));
  const parsedCodex = parseCodexQuota(codex);
  assert.deepEqual(parseCodexQuota(codex), parsedCodex);
  assert.deepEqual(codex, codexCopy, "parseCodexQuota must not mutate its input");
  assert.equal(parsedCodex.windows[0].remainingPercent, 40);
});

/* ------------------------------------------------------------------------------------------------
 * 2. /api/state path hygiene + the controlled /api/system/paths route
 * ---------------------------------------------------------------------------------------------- */

async function stateFixture(t) {
  const root = tempHome(t);
  const dataDir = path.join(root, "a very local data dir");
  fs.mkdirSync(dataDir, { recursive: true });
  const bridgeScript = path.join(root, "sentinels", "stdio-bridge.mjs");
  const rulesFile = path.join(root, "sentinels", "AGENTS.md");
  const skillsFile = path.join(root, "sentinels", "SKILL.md");
  const server = await createDaemonHttpServer({
    port: 0, store: { dataDir, settings: {} }, bridgeScript, rulesFile, skillsFile,
    clientRegistry: { listPublic: () => [] },
    orchestrator: { getDashboardState: async () => ({ settings: { enabled: true }, activeJobs: [] }) },
  });
  return { root, dataDir, bridgeScript, rulesFile, skillsFile, server };
}

test("/api/state no longer exposes this machine's absolute paths", { timeout: TIMEOUT }, async (t) => {
  const fixture = await stateFixture(t);
  const { server } = fixture;
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
    headers: { "X-Astand-UI-Token": server.uiToken }, signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(Object.hasOwn(state, "dataDir"), false, "top-level dataDir must be gone");
  assert.equal(Object.hasOwn(state.daemon, "bridgeScript"), false, "daemon.bridgeScript must be gone");
  assert.equal(Object.hasOwn(state.daemon, "rulesFile"), false, "daemon.rulesFile must be gone");
  assert.equal(Object.hasOwn(state.daemon, "skillsFile"), false);
  const bytes = JSON.stringify(state);
  assert.equal(bytes.includes(fixture.dataDir.replaceAll("\\", "/")), false);
  assert.equal(bytes.includes("sentinels"), false, "no sentinel local path may leak through /api/state");
  // The loopback gateway projection stays: it carries no filesystem path.
  assert.equal(state.daemon.loopbackAddress, `127.0.0.1:${server.port}`);
});

test("/api/system/paths is the single controlled carrier for those paths and requires the header token", { timeout: TIMEOUT }, async (t) => {
  const fixture = await stateFixture(t);
  const { server } = fixture;
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}/api/system/paths`;

  assert.equal((await fetch(url, { signal: AbortSignal.timeout(5000) })).status, 401, "no token -> 401");
  const queryOnly = await fetch(`${url}?uiToken=${server.uiToken}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(queryOnly.status, 401, "a URL-borne token never unlocks the filesystem map");

  const allowed = await fetch(url, { headers: { "X-Astand-UI-Token": server.uiToken }, signal: AbortSignal.timeout(5000) });
  assert.equal(allowed.status, 200);
  const payload = await allowed.json();
  assert.equal(payload.ok, true);
  assert.equal(path.resolve(payload.paths.dataDir), path.resolve(fixture.dataDir));
  for (const key of ["bridgeScript", "rulesFile", "skillsFile"]) {
    assert.equal(payload.paths[key], path.resolve(fixture[key]), key);
  }
});

test("client setup bundles reuse the same single path bundle", { timeout: TIMEOUT }, () => {
  const route = readSource("src/daemon/routes/clients-and-extensions.mjs");
  assert.match(route, /from "\.\.\/system-paths\.mjs"/, "the clients route must source paths from the controlled bundle");
  const server = readSource("src/daemon/http-server.mjs");
  assert.match(server, /from "\.\/system-paths\.mjs"/);
  assert.equal(/resolvedBridge\s*:/.test(server), false, "the state projection must not carry bridgeScript");
});

test("bundled plugin sync still reaches the registry pipeline after the module split", { timeout: TIMEOUT }, async (t) => {
  // `bundled.mjs` drives `registry.scanEntry` / `registry.applyCandidate`; a swallowed warning
  // would silently leave every bundled quota plugin unregistered, so assert the real outcome.
  const dataDir = tempHome(t);
  const registry = new PluginRegistry(dataDir, { bundledDir: path.join(ROOT, "plugins") });
  try {
    await registry.ready();
    assert.ok(registry.bundled.size > 0, "bundled packages must be registered");
    for (const id of registry.bundled) assert.ok(registry.entries.has(id), `${id} missing from the registry`);
    const list = await registry.list();
    assert.ok(list.some((item) => item.bundled === true), "the listing must expose the bundled flag");
  } finally {
    await registry.close();
  }
});

/* ------------------------------------------------------------------------------------------------
 * 3. Single source for the default loopback endpoint
 * ---------------------------------------------------------------------------------------------- */

test("127.0.0.1:3426 is declared once and imported everywhere", { timeout: TIMEOUT }, () => {
  assert.equal(DEFAULT_DAEMON_HOST, "127.0.0.1");
  assert.equal(DEFAULT_DAEMON_PORT, 3426);
  assert.equal(DEFAULT_DAEMON_URL, "http://127.0.0.1:3426");
  for (const rel of ["src/daemon/http-server.mjs", "src/daemon/index.mjs", "src/core/upstream/index.mjs", "src/core/clients-setup.mjs"]) {
    const source = readSource(rel);
    assert.equal(source.includes("3426"), false, `${rel} must not hardcode the default port`);
    assert.match(source, /DEFAULT_DAEMON_(?:HOST|PORT|URL)/, `${rel} must import the shared constant`);
  }
  assert.match(readSource("src/core/upstream/index.mjs"), /DEFAULT_DAEMON_HOST/, "health probes use the shared host");
});

/* ------------------------------------------------------------------------------------------------
 * 4. Login-side termination is the verifiable shared interface
 * ---------------------------------------------------------------------------------------------- */

test("cli-login terminates through the shared verifiable kill helper", { timeout: TIMEOUT }, async (t) => {
  assert.equal(killProcessTree, sharedKillProcessTree, "the login side must re-export the shared helper");
  const browser = readSource("src/core/cli-login/browser.mjs");
  assert.equal(/["'`]taskkill/i.test(browser), false, "no ad-hoc taskkill may survive in the login helper");
  assert.match(browser, /from "\.\.\/process-tree\.mjs"/);
  assert.equal(/from "\.\.\/\.\.\/engines\/base\.mjs"/.test(browser), false,
    "engines must not depend on the login helper; the shared helper lives in src/core");

  assert.deepEqual(await killProcessTree(null), {
    signaled: false, exited: false, verified: false, pid: null, method: "no_child",
  });

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const result = await killProcessTree(child);
  assert.equal(result.pid, child.pid);
  assert.equal(result.exited, true, "the login child must really be gone");
  assert.equal(result.verified, true, "and its exit must be verified, not assumed");
});

/* ------------------------------------------------------------------------------------------------
 * 5. Structural budget: five fat files <= 500 lines, zero import cycles
 * ---------------------------------------------------------------------------------------------- */

test("the five oversized backend/Rust files are split to <= 500 lines", { timeout: TIMEOUT }, () => {
  const budget = [
    "src/core/worktree.mjs",
    "src/core/worktree/git.mjs",
    "src/core/worktree/hydration.mjs",
    "src/core/worktree/wip.mjs",
    "src/core/plugins/registry.mjs",
    "src/core/plugins/pending-update.mjs",
    "src/core/plugins/install-flow.mjs",
    "src/core/plugins/source-sync.mjs",
    "src/core/quotas/registry.mjs",
    "src/core/quotas/targets.mjs",
    "src/core/quotas/credential-files.mjs",
    "src/core/model-cooldown.mjs",
    "src/core/model-cooldown-probe.mjs",
    "src/core/process-tree.mjs",
    "src/daemon/system-paths.mjs",
    "src/daemon/routes/system-paths.mjs",
    "desktop/src-tauri/src/main.rs",
    "desktop/src-tauri/src/resize_bands.rs",
  ];
  const over = budget.map((rel) => [rel, lineCount(rel)]).filter(([, lines]) => lines > 500);
  assert.deepEqual(over, [], `files over the 500-line budget: ${JSON.stringify(over)}`);
  assert.match(readSource("desktop/src-tauri/src/main.rs"), /^mod resize_bands;$/m);
  assert.equal(/mod resize_bands\s*\{/.test(readSource("desktop/src-tauri/src/main.rs")), false,
    "resize_bands must live in its own module file");
  assert.match(readSource("desktop/src-tauri/src/resize_bands.rs"), /#\[cfg\(test\)\]/,
    "the extracted module keeps its unit tests");
});

test("src/** keeps zero import cycles", { timeout: TIMEOUT }, () => {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:mjs|js)$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(ROOT, "src"));
  const graph = new Map();
  const importRe = /(?:^|[\s;])(?:import|export)\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const file of files) {
    const deps = [];
    for (const match of readSource(path.relative(ROOT, file).replaceAll("\\", "/")).matchAll(importRe)) {
      const spec = match[1];
      if (!spec.startsWith(".") || !/\.(?:mjs|js)$/.test(spec)) continue;
      const target = path.resolve(path.dirname(file), spec);
      if (fs.existsSync(target)) deps.push(target);
    }
    graph.set(file, deps);
  }
  const state = new Map();
  const stack = [];
  const cycles = [];
  const visit = (file) => {
    const seen = state.get(file);
    if (seen === 2) return;
    if (seen === 1) {
      cycles.push([...stack.slice(stack.indexOf(file)), file]
        .map((entry) => path.relative(ROOT, entry).replaceAll("\\", "/")).join(" -> "));
      return;
    }
    state.set(file, 1);
    stack.push(file);
    for (const dep of graph.get(file) || []) visit(dep);
    stack.pop();
    state.set(file, 2);
  };
  for (const file of files) visit(file);
  assert.deepEqual(cycles, []);
});

test("remote-console capability only trusts the default loopback console port", { timeout: TIMEOUT }, () => {
  const capability = JSON.parse(readSource("desktop/src-tauri/capabilities/remote-console.json"));
  assert.deepEqual(capability.remote.urls, ["http://127.0.0.1:3426", "http://localhost:3426"]);
  assert.equal(capability.local, false, "the console origin stays a remote origin");
  const allowed = capability.permissions.every((entry) => entry.startsWith("core:window:allow-"));
  assert.equal(allowed, true, "the remote console may only drive window chrome");
});
