import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";
import { buildLoginLaunchSpec, cancelAllCliLogins, getCliLoginStatus, openExternalUrl, startCliLogin } from "../src/core/cli-login.mjs";
import { resolveProfileDir } from "../src/core/cli-profiles.mjs";
import { RelayStore } from "../src/core/store.mjs";

const WATCHDOG_MS = 25_000;
const watchdog = setTimeout(() => {
  console.error(`GLOBAL TIMEOUT after ${WATCHDOG_MS}ms`);
  cancelAllCliLogins();
  process.exit(1);
}, WATCHDOG_MS);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTempDshHome(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.relative(process.cwd(), dir);
  try {
    return await fn(dir);
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeCredentials(dir, { token, deviceId = "a29a25b7-1182-440d-ae7a-d6a8d501ba79", flow = false } = {}) {
  const issuer = "https://platform.deepseek.com";
  const device = `  deepseek-account-platform/device:\n    kind: grant\n    payload:\n      id: ${deviceId}\n`;
  const account = token === undefined ? "" :
    `  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      token: ${token || '""'}\n      issuer: ${issuer}\n`;
  const records = flow ? `  {\n    deepseek-account-platform/device: { kind: grant, payload: { id: ${deviceId} } },\n` +
    `    deepseek-account-platform/default: { kind: grant, payload: { version: 1, token: ${JSON.stringify(token)}, issuer: ${issuer} } }\n  }\n` : device + account;
  fs.writeFileSync(path.join(dir, ".credentials.yaml"), `version: 1\nrecords:\n${records}`, { mode: 0o600 });
}

async function fetchAccounts(server, force = false) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/cli-engines/deepseek-harness/accounts${force ? "?force=1" : ""}`, {
    headers: { "X-Astand-UI-Token": server.uiToken },
    signal: AbortSignal.timeout(4_000),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text);
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function testIsolatedAccountProbe() {
  await withTempDshHome("astand-dsh-accounts-", async (dir) => {
    const store = new RelayStore(dir);
    const added = store.addCliAccountProfile("deepseek-harness", "191");
    assert.equal(added.ok, true);
    const profileDir = resolveProfileDir(dir, "deepseek-harness", added.profile.id);
    const orchestrator = {
      subscribe: () => () => {},
      getDashboardState: async () => ({ settings: store.getPublicState(), engines: {}, cliAccounts: {}, cliInstalls: {} }),
      getPerfSummary: () => ({ total: 0 }),
      getJobDetail: () => ({ ok: false, error: "not found" }),
    };
    const clientRegistry = { subscribe: () => () => {}, listPublic: () => [] };
    let server;
    try {
      server = await createDaemonHttpServer({
        store,
        telemetry: { clear() {} },
        orchestrator,
        clientRegistry,
        port: 0,
        uiToken: "test-ui-token",
        desktopHtmlPath: path.join(dir, "desktop.html"),
        bridgeScript: path.join(dir, "bridge.mjs"),
        rulesFile: path.join(dir, "AGENTS.md"),
        skillsFile: path.join(dir, "SKILL.md"),
        version: "1.0.0",
      });
      const profile = (result) => result.profiles.find((p) => p.id === added.profile.id);
      const initial = await fetchAccounts(server);
      assert.equal(profile(initial).loggedIn, false);
      writeCredentials(dir, { token: "mock-default-secret" });
      fs.mkdirSync(profileDir, { recursive: true });
      writeCredentials(profileDir);
      const deviceOnly = await fetchAccounts(server, true);
      assert.equal(deviceOnly.account.loggedIn, true);
      assert.equal(profile(deviceOnly).loggedIn, false);
      assert.ok(!JSON.stringify(deviceOnly).includes("mock-default-secret"), "credentials must never leak");

      writeCredentials(dir);
      writeCredentials(profileDir, { token: "" });
      const emptyGrant = await fetchAccounts(server, true);
      assert.equal(emptyGrant.account.loggedIn, false);
      assert.equal(profile(emptyGrant).loggedIn, false);

      writeCredentials(profileDir, { token: "mock-secret-value-123" });
      const refreshed = await fetchAccounts(server, true);
      assert.equal(refreshed.account.loggedIn, false);
      assert.equal(profile(refreshed).loggedIn, true);
      assert.ok(!JSON.stringify(refreshed).includes("mock-secret-value-123"), "credentials must never leak");
    } finally {
      try { await server?.close(); } catch {}
    }
  });
}

async function testDshWebLoginFlow(isolated) {
  await withTempDshHome("astand-dsh-login-", async (dir) => {
    const profileDir = isolated ? path.join(dir, "profile") : "";
    const credentialHome = profileDir || dir;
    const previousToken = isolated ? undefined : "mock-existing-token";
    if (previousToken) writeCredentials(credentialHome, { token: previousToken });
    const mockScript = path.join(dir, "mock-dsh.mjs");
    const pidFile = path.join(dir, "mock-dsh.pid");
    const authUrl = `http://${isolated ? "127.0.0.1" : "localhost"}:54321/?token=test`;
    fs.writeFileSync(
      mockScript,
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        'console.log("See https://example.com/docs");',
        'console.warn("http://127.0.0.1:43210/?token=wrong");',
        'console.log("Warning: dsh web: http://127.0.0.1:43210/?token=wrong");',
        'console.log("dsh web: http://127.0.0.1:43210/?token=wrong extra");',
        `setTimeout(() => process.stdout.write(${JSON.stringify(`dsh web: ${authUrl.slice(0, -4)}`)}), 250);`,
        'setTimeout(() => console.log("test"), 400);',
        "setTimeout(() => process.exit(0), 20_000);",
      ].join("\n"),
      "utf8"
    );
    const mockBin = { command: process.execPath, prefixArgs: [mockScript], useShell: false };
    const resolveBinary = () => mockBin;
    const spec = buildLoginLaunchSpec("deepseek-harness", { command: "dsh" }, "cn", profileDir, resolveBinary);
    assert.equal(spec.ok, true);
    assert.deepEqual(spec.args, [mockScript, "--profile", "web", "--port", "0", "--no-open"]);
    assert.equal(spec.env.DSH_HOME, credentialHome);

    try {
      const started = await startCliLogin({
        engineId: "deepseek-harness",
        autoOpen: false,
        profileDir,
        dataDir: dir,
        resolveBinary,
      });
      assert.equal(started.ok, true, started.error);
      assert.equal(started.login.status, "waiting_browser");
      assert.equal(started.login.authUrl, authUrl);
      assert.match(started.login.message, /DeepSeek Harness 本地网页/);

      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.ok(Number.isInteger(pid) && pid > 0, "mock dsh must report its pid");
      writeCredentials(credentialHome, { token: previousToken, deviceId: "d9ed8bd9-1cb5-4673-a763-0998a3452137", flow: !isolated });
      await sleep(1_700);
      assert.equal(getCliLoginStatus("deepseek-harness")?.status, "waiting_browser");
      assert.ok(isPidAlive(pid), "device changes must leave the web process running");

      writeCredentials(credentialHome, { token: "mock-credential-value-456", flow: !isolated });
      const snapshot = await waitFor(
        () => {
          const current = getCliLoginStatus("deepseek-harness");
          return current?.status === "succeeded" || current?.status === "failed" ? current : null;
        },
        8_000,
        "dsh credential polling"
      );
      assert.equal(snapshot.status, "succeeded", snapshot.error || "");
      assert.equal(snapshot.message, "登录成功！");
      assert.ok(!JSON.stringify(snapshot).includes("mock-credential-value-456"));

      await waitFor(() => !isPidAlive(pid), 8_000, "temporary dsh web process exit");
    } finally {
      cancelAllCliLogins();
    }
  });
}

function testOpenExternalUrlPolicy() {
  const calls = [];
  const fakeExec = (...args) => {
    calls.push(args);
  };
  assert.equal(openExternalUrl("https://example.com/oauth?x=1", fakeExec).ok, true);
  assert.equal(openExternalUrl("http://127.0.0.1:54321/?token=test", fakeExec).ok, true);
  assert.equal(openExternalUrl("http://localhost:8080/callback", fakeExec).ok, true);
  assert.equal(calls.length, 3);
  const rejected = openExternalUrl("http://example.com/login", fakeExec);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /loopback/i);
  assert.equal(calls.length, 3);
}

async function main() {
  try {
    await testIsolatedAccountProbe();
    console.log("PASS  isolated dsh account probe");
    await testDshWebLoginFlow(true);
    await testDshWebLoginFlow(false);
    console.log("PASS  dsh web login capture, new and changed grants, and process cleanup");
    testOpenExternalUrlPolicy();
    console.log("PASS  openExternalUrl allows https / loopback http and rejects external http");
    console.log("\nALL DSH LOGIN TESTS PASSED");
  } finally {
    clearTimeout(watchdog);
  }
}

main().catch((err) => {
  console.error("FAIL", err?.stack || err);
  process.exitCode = 1;
});
