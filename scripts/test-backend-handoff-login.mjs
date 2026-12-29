import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startCliLogin } from "../src/core/cli-login/runner.mjs";
import { cancelCliLogin, getCliLoginStatus } from "../src/core/cli-login/sessions.mjs";
import { probeCliAccountInfo } from "../src/core/cli-profiles.mjs";
import { buildClientSetupBundle } from "../src/core/clients-setup.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { readKimiMiMoQuota } from "../src/core/quotas/providers/kimi-mimo.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { windowsFolderDialog } from "../src/daemon/routes/windows-folder-dialog.mjs";
import { createPluginsView } from "../src/desktop-ui/pages/plugins/plugins-view.js";
import { setState, state } from "../src/desktop-ui/core/ui-state.js";
import { codexWritableRoots } from "../src/engines/codex/connection.mjs";

const TIMEOUT = { timeout: 8000 };
const telemetry = { record() {}, getSummary: () => ({}) };
const codex = "cli:codex:gpt-5-codex";
const claude = "cli:claude-code:claude-opus-4-6";

async function withFixture(label, task) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "astand-backend-" + label + "-"));
  try {
    return await task(root);
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("observed tool work blocks unsafe replay across accounts and APIs, preserves character counts", TIMEOUT, () =>
  withFixture("fallback", async (dataDir) => {
    const store = new RelayStore(dataDir);
    store.addCliAccountProfile("codex", { label: "Backup" });
    store.updateTopSettings({ enabled: true, autoFallbackOnLimit: true, roles: { oracle: { queue: [codex, claude] } } });
    const relay = new RelayOrchestrator(store, telemetry);
    const progress = deferred();
    const release = deferred();
    const original = "  Preserve leading whitespace.\n" + "x".repeat(4200) + "\nTrailing whitespace.  \n";
    const answer = "a".repeat(72);
    const attemptLog = "test command executed";
    let received;
    let attemptCount = 0;
    let claudeCalled = false;
    relay.engines.codex.readRateLimits = async () => null;
    assert.equal(relay.engines.codex.dataDir, dataDir);
    assert.deepEqual(codexWritableRoots(dataDir), [path.join(dataDir, "extensions", "skills"), path.join(dataDir, "handoff-logs")]);
    relay.engines.codex.runTurn = async ({ prompt, onActivity }) => {
      attemptCount += 1;
      if (attemptCount === 1) {
        onActivity({ id: "thought", type: "thought", kind: "thought", summary: "internal", outputChars: 29_355 });
        onActivity({ id: "tool", type: "cmd_done", kind: "cmd", summary: attemptLog, outputChars: 29_427 });
        onActivity({ id: "message", type: "output", kind: "output", summary: "answer", detail: answer.slice(0, 10), outputChars: 10 });
        onActivity({ id: "message", type: "output", kind: "output", summary: "answer", detail: answer, outputChars: answer.length });
        progress.resolve();
        await release.promise;
        throw Object.assign(new Error("HTTP 429 quota exhausted"), { isRateLimit: true });
      }
      received = prompt;
      onActivity({ id: "message", type: "output", kind: "output", summary: "next", detail: "Finished", outputChars: 8 });
      return { text: "Finished", elapsedMs: 1, sessionId: "fixture-backup-account", usage: { cacheReported: false } };
    };
    relay.engines["claude-code"].runTurn = async () => {
      claudeCalled = true;
      throw new Error("cross-model fallback must never run under D11");
    };
    try {
      const started = await relay.ask({ cwd: dataDir, prompt: original, waitSec: 0 });
      await progress.promise;
      const running = relay.getJobDetail(started.jobId).job;
      assert.equal(running.charCount, 72);
      assert.equal(running.outputChars, 72);
      assert.equal(running.previewTruncated, false);
      release.resolve();
      const receipt = await relay.poll(started.jobId, { waitSec: 2 });
      assert.equal(receipt.status,"failed",receipt.text);
      assert.equal(attemptCount,1,"never replay side effects on a backup");
      assert.equal(received,undefined);
      assert.equal(claudeCalled,false);
      const finished = relay.getJobDetail(started.jobId).job;
      assert.equal(finished.charCount,72);
      assert.equal(finished.engine, "codex");
      relay.jobs.delete(started.jobId);
      const reopened = relay.getJobDetail(started.jobId).job;
      assert.equal(reopened.outputChars,72);
    } finally {
      release.resolve();
      await relay.shutdown();
    }
  }));

test("startup recovery restores the model transition and character count from a dead host checkpoint", TIMEOUT, () =>
  withFixture("crash", async (dataDir) => {
    const store = new RelayStore(dataDir);
    const jobId = "job_crashed";
    const startedAt = Date.now() - 3000;
    const logPath = path.join(dataDir, "handoff-logs", `${jobId}.log`);
    const fallbackChain = [{ fromEngine: "codex", fromModelName: "Codex fixture", toEngine: "claude-code",
      toModelName: "Claude fixture", reason: "429", logPath, at: new Date(startedAt + 1000).toISOString() }];
    const jobsDir = path.join(dataDir, "jobs");
    await fs.mkdir(jobsDir, { recursive: true });
    await fs.writeFile(path.join(jobsDir, `${jobId}.status.json`), JSON.stringify({
      jobId, role: "oracle", cwd: dataDir, engine: "claude-code", startedAt, updatedAt: Date.now(),
      pid: 2_147_483_647, status: "running", fallbackChain, charCount: 13_000,
    }));
    const relay = new RelayOrchestrator(store, telemetry);
    try {
      const { job } = relay.getJobDetail(jobId);
      assert.equal(job.status, "interrupted");
      assert.deepEqual(job.fallbackChain, fallbackChain);
      assert.equal(job.previousEngine, "codex");
      assert.equal(job.previousModelName, "Codex fixture");
      assert.equal(job.charCount, 13_000);
      assert.equal(job.outputChars, 13_000);
      const { interruptedJobs: [interrupted] } = await relay.sessionAction({ action: "status" });
      assert.deepEqual(interrupted.fallbackChain, fallbackChain);
      assert.equal(interrupted.charCount, 13_000);
    } finally {
      await relay.shutdown();
    }
  }));

test("unauthenticated plugin snapshots retain localized credential diagnostics in the plugin drawer", TIMEOUT, async () => {
  const plugin = {
    id: "fixture", name: "Fixture", enabled: true, status: "ok", credentials: [], allowedDomains: [], authorizationOptions: [],
    snapshots: [{ status: "unauthenticated", region: "default", windows: [] }],
    lastError: { code: "credential_expired", messageZh: "凭据已过期", messageEn: "Credential expired",
      slot: "access_token", host: "api.fixture.example", httpStatus: 401 },
  };
  const view = createPluginsView({ api: async () => ({ plugins: [plugin] }), schedule() {}, ui: {} });
  await view.handleAction("plugin-retry", { dataset: {} });
  const originalState = state;
  try {
    for (const [lang, message] of [["zh", plugin.lastError.messageZh], ["en", plugin.lastError.messageEn]]) {
      setState({ settings: { lang } });
      assert.ok(!view.renderPage().includes(message));
      const html = view.renderModal({ form: "manage", id: plugin.id, key: 1 });
      assert.ok(html.includes(message));
      assert.match(html, /plugin-error-detail">access_token · api\.fixture\.example · HTTP 401 · credential_expired/);
    }
  } finally {
    setState(originalState);
  }
});

test("large assistant output alone activates the running preview limit", TIMEOUT, () =>
  withFixture("preview", async (dataDir) => {
    const store = new RelayStore(dataDir);
    store.updateTopSettings({ enabled: true, roles: { oracle: { queue: [codex] } } });
    const relay = new RelayOrchestrator(store, telemetry);
    const release = deferred();
    const text = "abc".repeat(4500);
    relay.engines.codex.readRateLimits = async () => null;
    relay.engines.codex.runTurn = async ({ onActivity }) => {
      onActivity({ id: "assistant", type: "output", kind: "output", summary: "assistant",
        outputChars: text.length, detail: text.slice(-12_000) });
      await release.promise;
      return { text, elapsedMs: 1, sessionId: "fixture-preview", usage: { cacheReported: false } };
    };
    try {
      const { jobId } = await relay.ask({ cwd: dataDir, prompt: "Stream a long reply", waitSec: 0 });
      const job = relay.getJobDetail(jobId).job;
      assert.equal(job.charCount, text.length);
      assert.equal(job.previewTruncated, true);
      assert.equal(job.finalText, text.slice(-12_000));
      release.resolve();
      assert.equal((await relay.poll(jobId, { waitSec: 2 })).status, "completed");
    } finally {
      release.resolve();
      await relay.shutdown();
    }
  }));

test("Amp and MiMo keep stdin open and give an exact terminal command when startup stalls", TIMEOUT, () =>
  withFixture("login", async (dir) => {
    const pipeFixture = path.join(dir, "pipe.cjs");
    await fs.writeFile(pipeFixture, 'process.stdin.resume(); process.stdin.once("end", () => process.exit(2)); setTimeout(() => { console.log("https://example.com/login"); process.exitCode = 0; process.stdin.pause(); }, 100);');
    const stallFixture = path.join(dir, "stall.cjs");
    await fs.writeFile(stallFixture, "setTimeout(() => {}, 1500);");
    for (const [engineId, manualCommand] of [["amp", "amp login"], ["mimo", "mimo auth login"]]) {
      const resolved = (file) => () => ({ command: process.execPath, prefixArgs: [file] });
      try {
        const browser = await startCliLogin({ engineId, autoOpen: false, resolveBinary: resolved(pipeFixture), startupStallMs: 2000 });
        assert.equal(browser.login.authUrl, "https://example.com/login");
        const end = performance.now() + 1500;
        while (getCliLoginStatus(engineId).status === "waiting_browser" && performance.now() < end) await delay(20);
        assert.equal(getCliLoginStatus(engineId).status, "succeeded");
        const stalled = await startCliLogin({ engineId, autoOpen: false, resolveBinary: resolved(stallFixture), startupStallMs: 300 });
        assert.equal(stalled.login.status, "needs_manual_login");
        assert.equal(stalled.login.manualCommand, manualCommand);
        assert.equal(stalled.login.error, "");
        assert.ok(stalled.login.finishedAt >= stalled.login.startedAt);
      } finally {
        cancelCliLogin(engineId);
      }
    }
  }));

test("local account probes align the AGY dashboard and detail and read Windows MiMo credentials", TIMEOUT, () =>
  withFixture("probes", async (home) => {
    const env = { APPDATA: path.join(home, "roaming") };
    const put = async (file, data) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify(data));
    };
    const scoped = { env, home };
    await put(path.join(home, ".local", "share", "amp", "accounts.json"), {
      activeAccountId: "me", accounts: [{ id: "me", email: "fixture@example.com" }],
    });
    assert.equal((await probeCliAccountInfo("amp", {}, "", scoped)).email, "fixture@example.com");
    await put(path.join(env.APPDATA, "mimocode", "auth.json"), { mimo: { accessToken: "synthetic-token" } });
    assert.equal((await probeCliAccountInfo("mimo", {}, "", scoped)).status, "ready");
    const quota = await readKimiMiMoQuota({ ...scoped, region: "mimo", readJson: async (file) => JSON.parse(await fs.readFile(file, "utf8")),
      fetchJson: async (_url, { headers }) => {
        assert.equal(headers.Authorization, "Bearer synthetic-token");
        return { response: { ok: true }, json: { object: "token_plan", quota: { total_credits: 10, used_credits: 1, remaining_credits: 9 } } };
      } });
    assert.equal(quota.windows[0].remaining, 9);
    const methods = createCliEnginesMethods(() => methods.private);
    const agy = { store: { dataDir: home }, quotaRegistry: { hasQuotaAccountEvidence: () => true } };
    const listAccount = methods.private.getCliAccountSnapshot.call(agy, "agy", { installed: true });
    const detail = await probeCliAccountInfo("agy", {}, "", { ...scoped, agyQuotaAvailable: true });
    assert.equal(listAccount.status, "ready");
    assert.equal(detail.status, listAccount.status);
    assert.equal((await probeCliAccountInfo("agy", {}, "", scoped)).status, "logged_out");
  }));

test("universal setup includes the conditional Codex continue rule in both languages", TIMEOUT, () => {
  const setup = buildClientSetupBundle({}, "fixture-token", {
    httpUrl: "http://127.0.0.1:0/mcp", bridgeScript: "fixture.mjs", rulesFile: "AGENTS.md", skillsFile: "SKILL.md",
  });
  assert.match(setup.promptZh, /Codex .*继续/);
  assert.match(setup.promptEn, /For Codex desktop or CLI.*continue/);
});

test("Windows native picker compiles the IFileOpenDialog without displaying UI", TIMEOUT, () => {
  assert.match(windowsFolderDialog, /FOS_PICKFOLDERS \| FOS_FORCEFILESYSTEM/);
  if (process.platform !== "win32") return;
  const compileOnly = windowsFolderDialog.slice(0, windowsFolderDialog.lastIndexOf("[Console]::Out.Write")) +
    "\n[Console]::Out.Write([AstandFolderDialog].Name)";
  const script = Buffer.from("$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue';\n" + compileOnly, "utf16le").toString("base64");
  const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", script],
    { encoding: "utf8", timeout: 6000, windowsHide: true });
  assert.equal(result.trim(), "AstandFolderDialog");
});
