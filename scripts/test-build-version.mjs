/**
 * 离线单测 — 构建版本与 Git 短哈希。
 *
 * 不起守护进程常驻、不起 watcher：每个用例都带显式超时，HTTP 断言只在端口 0 上拉起一次
 * `createDaemonHttpServer` 并在 finally 里关闭。打包产物断言要求先跑过 `node scripts/build.mjs`。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildEsbuildDefines,
  buildEnvVars,
  formatBuildDisplay,
  resolveBuildInfo,
} from "../src/core/build-info.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const ESCAPED_VERSION = PACKAGE_VERSION.replace(/\./g, "\\.");
const TIMEOUT = 15000;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-build-version-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("formatBuildDisplay renders every combination of available parts", { timeout: TIMEOUT }, () => {
  assert.equal(PACKAGE_VERSION, "2.1.0", "package.json carries the expected release version");
  assert.equal(formatBuildDisplay({ version: PACKAGE_VERSION, gitHash: "3910ef7", buildDate: "2026-12-19" }), `${PACKAGE_VERSION} (3910ef7 · 2026-12-19)`);
  assert.equal(formatBuildDisplay({ version: PACKAGE_VERSION, gitHash: "", buildDate: "2026-12-19" }), `${PACKAGE_VERSION} (2026-12-19)`);
  assert.equal(formatBuildDisplay({ version: PACKAGE_VERSION, gitHash: "3910ef7", buildDate: "" }), `${PACKAGE_VERSION} (3910ef7)`);
  assert.equal(formatBuildDisplay({ version: PACKAGE_VERSION, gitHash: "", buildDate: "" }), PACKAGE_VERSION);
  assert.equal(formatBuildDisplay({ version: PACKAGE_VERSION }), PACKAGE_VERSION);
  assert.equal(formatBuildDisplay(), "");
});

test("resolveBuildInfo honours explicit overrides and a working git", { timeout: TIMEOUT }, () => {
  const explicit = resolveBuildInfo({ version: "9.9.9", gitHash: "abc1234", buildDate: "2026-01-02" });
  assert.deepEqual(explicit, {
    version: "9.9.9",
    gitHash: "abc1234",
    buildDate: "2026-01-02",
    display: "9.9.9 (abc1234 · 2026-01-02)",
  });

  // An explicit empty hash must stay empty (never silently re-resolved).
  assert.equal(resolveBuildInfo({ version: "1.0.0", gitHash: "", buildDate: "2026-01-02" }).display, "1.0.0 (2026-01-02)");

  const fromGit = resolveBuildInfo({ rootDir: ROOT, runGit: () => "3910ef7\n" });
  assert.equal(fromGit.gitHash, "3910ef7");
  assert.equal(fromGit.version, PACKAGE_VERSION);
  assert.match(fromGit.buildDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(fromGit.display, `${PACKAGE_VERSION} (3910ef7 · ${fromGit.buildDate})`);
});

test("resolveBuildInfo degrades gracefully without git or package.json", { timeout: TIMEOUT }, (t) => {
  const dir = tempDir(t);

  // A missing git binary / missing .git must never throw.
  const thrown = resolveBuildInfo({ rootDir: dir, runGit: () => { throw new Error("spawn git ENOENT"); } });
  assert.equal(thrown.gitHash, "");
  assert.equal(thrown.version, PACKAGE_VERSION, "falls back to PLUGIN_VERSION when package.json is absent");
  assert.equal(thrown.display, `${PACKAGE_VERSION} (${thrown.buildDate})`);

  // Real git against a non-git temp dir: either empty, or a short hash — never a crash.
  const real = resolveBuildInfo({ rootDir: dir });
  assert.equal(typeof real.gitHash, "string");
  if (!real.gitHash) assert.equal(real.display, `${PACKAGE_VERSION} (${real.buildDate})`);
  else assert.match(real.display, new RegExp(`^${ESCAPED_VERSION} \\([0-9a-f]{4,} · \\d{4}-\\d{2}-\\d{2}\\)$`));
});

test("esbuild define and env maps carry the same four constants", { timeout: TIMEOUT }, () => {
  const info = resolveBuildInfo({ version: PACKAGE_VERSION, gitHash: "3910ef7", buildDate: "2026-12-19" });
  const defines = buildEsbuildDefines(info);
  assert.deepEqual(defines, {
    __ASTAND_BUILD_VERSION__: JSON.stringify(PACKAGE_VERSION),
    __ASTAND_BUILD_GIT_HASH__: '"3910ef7"',
    __ASTAND_BUILD_DATE__: '"2026-12-19"',
    __ASTAND_BUILD_DISPLAY__: JSON.stringify(`${PACKAGE_VERSION} (3910ef7 · 2026-12-19)`),
  });
  assert.deepEqual(buildEnvVars(info), {
    ASTAND_BUILD_VERSION: PACKAGE_VERSION,
    ASTAND_BUILD_GIT_HASH: "3910ef7",
    ASTAND_BUILD_DATE: "2026-12-19",
    ASTAND_BUILD_DISPLAY: `${PACKAGE_VERSION} (3910ef7 · 2026-12-19)`,
  });
  // A display that is not supplied is derived, never emitted as an empty string.
  assert.equal(buildEsbuildDefines({ version: PACKAGE_VERSION, gitHash: "", buildDate: "2026-12-19" }).__ASTAND_BUILD_DISPLAY__, JSON.stringify(`${PACKAGE_VERSION} (2026-12-19)`));
});

test("bundled daemon and desktop page carry baked-in build metadata", { timeout: TIMEOUT }, () => {
  const expected = resolveBuildInfo({ rootDir: ROOT });
  const daemonPath = path.join(ROOT, "dist", "daemon.mjs");
  const htmlPath = path.join(ROOT, "dist", "desktop.html");
  assert.ok(fs.existsSync(daemonPath), "run `node scripts/build.mjs` before this test");
  assert.ok(fs.existsSync(htmlPath), "run `node scripts/build.mjs` before this test");

  const daemonText = fs.readFileSync(daemonPath, "utf8");
  for (const symbol of ["__ASTAND_BUILD_VERSION__", "__ASTAND_BUILD_GIT_HASH__", "__ASTAND_BUILD_DATE__", "__ASTAND_BUILD_DISPLAY__"]) {
    assert.ok(!daemonText.includes(symbol), `${symbol} must be replaced at bundle time`);
  }
  assert.ok(daemonText.includes(JSON.stringify(expected.version)), "daemon bundle carries the version literal");

  const html = fs.readFileSync(htmlPath, "utf8");
  assert.ok(!html.includes("__ASTAND_BUILD_DISPLAY__"), "the browser bundle must not keep the raw define");
  assert.ok(html.includes(expected.display), `desktop.html must carry ${expected.display}`);
});

test("/api/health and /api/state expose buildInfo", { timeout: TIMEOUT }, async (t) => {
  const root = tempDir(t);
  const server = await createDaemonHttpServer({
    port: 0,
    store: { dataDir: root },
    clientRegistry: { listPublic: () => [] },
    orchestrator: { getDashboardState: async () => ({ settings: { enabled: true } }) },
  });
  t.after(() => server.close());

  const health = await fetch(`http://127.0.0.1:${server.port}/api/health`, { signal: AbortSignal.timeout(4000) });
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.version, PACKAGE_VERSION);
  assert.equal(typeof healthBody.pid, "number");
  assert.equal(typeof healthBody.dataDirHash, "string");
  assert.equal(typeof healthBody.buildInfo?.display, "string");
  assert.equal(healthBody.buildInfo.display, formatBuildDisplay(healthBody.buildInfo));
  assert.ok(healthBody.buildInfo.display.startsWith(PACKAGE_VERSION));

  const state = await fetch(`http://127.0.0.1:${server.port}/api/state`, {
    headers: { "X-Astand-UI-Token": server.uiToken },
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(state.status, 200);
  const stateBody = await state.json();
  assert.equal(stateBody.version, PACKAGE_VERSION, "the legacy version field stays intact");
  assert.equal(stateBody.buildInfo?.display, healthBody.buildInfo.display);
  assert.equal(stateBody.buildInfo?.version, PACKAGE_VERSION);
});
