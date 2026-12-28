import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RelayOrchestrator } from "../src/core/orchestrator.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { classifyChannelFailure } from "../src/core/model-cooldown.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";
import { AcpEngine } from "../src/engines/acp.mjs";
import { runCodexTurn } from "../src/engines/codex/turn.mjs";

const HERE = fileURLToPath(import.meta.url);
const DOORBELL = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));
const INSPECTOR = { mode: "api", apiKey: "fixture-key", baseUrl: "https://fixture.invalid", modelName: "fixture" };

function mockAgent() {
  const args = process.argv.slice(3);
  const configDir = args.includes("--config-dir") ? args[args.indexOf("--config-dir") + 1]
    : (process.env.XDG_CONFIG_HOME || "").includes("cli-profiles") ? process.env.XDG_CONFIG_HOME : "";
  const exitFile = args.includes("--exit-file") ? args[args.indexOf("--exit-file") + 1] : "";
  const gateFile = args.includes("--gate-file") ? args[args.indexOf("--gate-file") + 1] : "";
  let sequence = 0;
  let promptId = null;
  let backgroundTurnId;
  let untaggedSessionId;
  let gateTimer;
  const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const untaggedText = (sessionId, text) => send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
  const io = readline.createInterface({ input: process.stdin });
  io.on("close", () => {
    clearInterval(gateTimer);
    if (exitFile) fs.writeFileSync(exitFile, JSON.stringify({ cwd: process.cwd(), exists: fs.existsSync(process.cwd()) }));
    process.exit(0);
  });
  io.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "session/cancel") {
      if (promptId?.ack) send({ id: promptId.id, result: { stopReason: "cancelled" } });
      return;
    }
    if (method === "session/new") return send({ id, result: { sessionId: process.pid + "-" + ++sequence } });
    if (method === "session/set_mode" && params.sessionId === untaggedSessionId) {
      untaggedText(untaggedSessionId, "old untagged output during setup");
    }
    if (method !== "session/prompt") return send({ id, result: {} });
    const { sessionId } = params;
    const task = params.prompt[0].text.split("\n").at(-1);
    const turnId = "turn-" + id;
    const update = (value, generation = turnId) =>
      send({ method: "session/update", params: { sessionId, turnId: generation, update: value } });
    const text = (value) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
    const oldText = (value, oldTurnId) => update({
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: value },
    }, oldTurnId);
    if (task === "next" && backgroundTurnId) {
      oldText("old generation output while active", backgroundTurnId);
      oldText("untagged late output while active", null);
    }
    if (task === "untagged") {
      oldText("standard ACP stream", null);
      return send({ id, result: { stopReason: "end_turn" } });
    }
    if (task === "untagged-first" || task === "untagged-next") {
      untaggedText(sessionId, task);
      send({ id, result: { stopReason: "end_turn" } });
      if (task === "untagged-first") untaggedSessionId = sessionId;
      else {
        untaggedText(sessionId, "old untagged output after the next reply");
        untaggedText(sessionId, "new untagged output after the next reply");
      }
      return;
    }
    if (task === "empty") return send({ id, result: { stopReason: "end_turn" } });
    if (task === "quota" || (task === "rotate" && !configDir)) {
      return send({ id, result: { stopReason: task === "quota" ? "insufficient_balance" : "quota_exceeded" } });
    }
    if (task === "hanging" || task === "cancel-ack") {
      promptId = { id, ack: task === "cancel-ack" };
      return update({ sessionUpdate: "_provider_queue", state: "queued", queue: { position: 3 }, retryAfterMs: 150 });
    }
    if (task === "tool-only") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "call", status: "completed", title: "Read file" });
    } else if (task === "large") {
      text("begin:" + "a".repeat(13_000));
      text(":latest");
    } else {
      text(task.startsWith("background") ? "Dispatched internal subagents. Waiting for results." : configDir || task);
    }
    send({ id, result: { stopReason: "end_turn", turnId } });
    if (task === "background") {
      setTimeout(() => text("Consolidated results: all checks passed."), 700);
    } else if (task === "background-crash") {
      setTimeout(() => process.exit(7), 500);
    } else if (task === "background-old") {
      backgroundTurnId = turnId;
      setTimeout(() => {
        text("old generation output");
        oldText("untagged late output after completion", null);
      }, 350);
    } else if (task === "background-gated") {
      gateTimer = setInterval(() => {
        if (!gateFile || !fs.existsSync(gateFile)) return;
        clearInterval(gateTimer);
        text("Consolidated results: all checks passed.");
      }, 25);
    }
  });
}

function dirFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave3a-"));
  return { root, clean: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeEngine({ id = "opencode", args = [], reapIdleMs = 15_000, cancelMs = 200 } = {}) {
  return new UniversalAcpEngine({ id, readOnlyMode: "plan", writeMode: "build", args: [HERE, "--fake-acp", ...args] },
    () => ({ command: process.execPath }), { reapIdleMs, cancelMs });
}

function run(engine, cwd, prompt, extra) {
  return engine.runTurn({ cwd, role: "oracle", prompt, idleTimeoutMs: 4000, absoluteTimeoutMs: 6000, ...extra });
}

async function until(fn) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await delay(15);
  }
  assert.fail("Fixture condition did not become true within 5s");
}

function relayFixture(root, engine, overrides = {}) {
  const queue = [{ id: "fixture-model", mode: "cli", engine: engine.id, name: "Fixture ACP" }];
  const cooldownCalls = [];
  // A hard wall must be persisted and readable before account rotation. Use the
  // production cooldown ledger in this disposable data directory, not a write-only spy.
  const store = Object.assign(new RelayStore(root), {
    settings: { enabled: true, maxConcurrency: 4, silentCheckinMin: 3, longRunCheckinMin: 1,
      autoFallbackOnLimit: true, lang: "en", ...overrides },
    getModelById: (id) => id === "inspector" ? INSPECTOR : queue.find((model) => model.id === id),
    getRoleConfig: () => ({ queue }),
    // Pool A #50: the default fixture engine is now the allowlisted opencode, whose isolation
    // gate requires at least one enabled account profile.
    getCliAccountProfiles: () => [{ id: "default", enabled: true }],
    setSessionById() {},
    getSessionById() {},
  });
  const writeCooldown = store.setCooldown.bind(store);
  store.setCooldown = (...args) => {
    cooldownCalls.push(args);
    return writeCooldown(...args);
  };
  const relay = new RelayOrchestrator(store, { record() {} });
  relay.engines[engine.id] = engine;
  return { relay, queue, cooldownCalls };
}

const snap = (root, id) => JSON.parse(fs.readFileSync(path.join(root, "jobs", id + ".status.json"), "utf8"));
const ask = (relay, cwd, prompt, extra) => relay.ask({ cwd, prompt, waitSec: 2, ...extra });

if (process.argv[2] === "--fake-acp") {
  mockAgent();
} else {
  await test("empty ACP turns alone are not throttling; explicit quota, tool-only and rolling output stay distinct", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    const engine = makeEngine();
    try {
      await assert.rejects(run(engine, root, "empty"), (error) => /EMPTY_TURN/.test(error.message) &&
        classifyChannelFailure(error) === null);
      await assert.rejects(run(engine, root, "quota"), (error) => classifyChannelFailure(error) === "quota");
      const only = await run(engine, root, "tool-only");
      assert.equal(only.text, "");
      assert.equal(only.actions.length, 1);
      const { relay } = relayFixture(root, engine);
      try {
        const result = await ask(relay, root, "large");
        assert.equal(result.status, "completed");
        const { job } = relay.getJobDetail(result.jobId);
        const activity = job.activities.find((row) => row.kind === "output");
        assert.equal(activity.detail.length, 12_000);
        assert.match(activity.detail, /:latest$/);
        assert.equal(activity.outputChars, 13_013);
        assert.equal(job.outputChars, 13_013);
        assert.match(fs.readFileSync(result.outputPath, "utf8"), /begin:/);
      } finally {
        await relay.shutdown();
      }
    } finally {
      await engine.shutdown();
      clean();
    }
  });

  await test("idle reap respects active turns and leases, cancel falls back to killing an unresponsive process", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    const engine = makeEngine({ reapIdleMs: 110, cancelMs: 120 });
    try {
      let ready;
      const pending = run(engine, root, "hanging", { onActivity: (activity) => { ready = activity; } });
      const failure = assert.rejects(pending, /process exited|teardown/);
      await until(() => ready);
      assert.equal(ready.type, "status");
      assert.match(ready.detail, /queued.*position: 3.*150/);
      const state = [...engine.clients.values()][0];
      const [sid] = state.sessions;
      await delay(250);
      assert.equal(state.proc.exitCode, null);
      await engine.interruptTurn(sid);
      await failure;
      assert.ok(state.proc.exitCode != null || state.proc.signalCode != null);
      let generation;
      await run(engine, root, "normal", { onAfterglow: (event) => { generation = event.generation; } });
      const release = generation.acquire();
      assert.ok(release);
      await delay(250);
      assert.equal(engine.clients.size, 1);
      release();
      await until(() => engine.clients.size === 0);
      assert.equal(generation.acquire(), null);
      ready = null;
      const ack = run(engine, root, "cancel-ack", { onActivity: (activity) => { ready = activity; } });
      await until(() => ready);
      const active = [...engine.clients.values()][0];
      assert.equal(await engine.interruptTurn([...active.sessions][0]), true);
      assert.equal((await ack).interrupted, true);
      assert.equal(active.proc.exitCode, null);
    } finally {
      await engine.shutdown();
      clean();
    }
  });

  await test("dedicated ACP client rejects empty output and reaps only the released working directory", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    const engine = new AcpEngine(root, { reapIdleMs: 1500 });
    const env = { PATH: process.env.PATH, DSH_HOME: process.env.DSH_HOME };
    try {
      const binDir = path.join(root, "bin");
      const binJs = path.join(binDir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      fs.mkdirSync(path.dirname(binJs), { recursive: true });
      const shim = process.platform === "win32" ? "dsh.exe" : "dsh";
      fs.writeFileSync(path.join(binDir, shim), "", { mode: 0o755 });
      fs.writeFileSync(binJs, 'process.argv.splice(2, Infinity, "--fake-acp");\nimport(' +
        JSON.stringify(pathToFileURL(HERE).href) + ');');
      process.env.PATH = binDir + path.delimiter + (env.PATH || "");
      process.env.DSH_HOME = root;
      const a = fs.mkdirSync(path.join(root, "a"), { recursive: true });
      const b = fs.mkdirSync(path.join(root, "b"), { recursive: true });
      const model = { id: "dsh-fixture", source: "dsh", modelName: "fixture" };
      await assert.rejects(run(engine, a, "empty", { model }), /EMPTY_TURN/);
      const [first, second] = await Promise.all([
        run(engine, a, "first", { model }),
        run(engine, b, "second", { model }),
      ]);
      assert.notEqual(first.sessionId, second.sessionId);
      assert.equal(engine.clients.size, 2);
      assert.equal((await engine.releaseCwd(a)).verified, true);
      assert.equal(engine.clients.size, 1);
      await until(() => engine.clients.size === 0);
    } finally {
      await engine.shutdown();
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      clean();
    }
  });

  await test("generation-owned background output is appended while completed and can also be suspended and judged", { timeout: 12_000 }, async (t) => {
    const { root, clean } = dirFixture();
    const engine = makeEngine({ reapIdleMs: 1000 });
    const { relay } = relayFixture(root, engine, { inspectorEnabled: true, inspectorModelId: "inspector" });
    t.mock.method(globalThis, "fetch", async (_url, options) => {
      const body = JSON.parse(options.body).messages.map((message) => message.content).join("\n");
      assert.match(body, /small slices of the same files/);
      assert.match(body, /Consolidated results: all checks passed/);
      return Response.json({ choices: [{ message: { content: "VERDICT: COMPLETE\nREASON: The consolidated result is present." } }] });
    });
    try {
      const first = await ask(relay, root, "background");
      const initial = snap(root, first.jobId);
      await until(() => snap(root, first.jobId).outputVersion > initial.outputVersion);
      assert.equal(snap(root, first.jobId).status, "completed");
      assert.match(fs.readFileSync(first.outputPath, "utf8"), /Consolidated results/);
      assert.match((await relay.poll(first.jobId)).text, /Consolidated results/);

      const second = await ask(relay, root, "background");
      const suspended = await relay.sessionAction({ action: "suspend_wait", jobId: second.jobId });
      assert.equal(suspended.ok, true);
      assert.equal(snap(root, second.jobId).suspended, true);
      const running = spawnSync(process.execPath, [DOORBELL, "--data-dir", root, "--timeout-sec", "0.1", second.jobId],
        { timeout: 3500, encoding: "utf8" });
      assert.equal(running.status, 1);
      assert.match(running.stdout, /\[SUSPENDED_WAIT\]/);
      await until(() => fs.readFileSync(second.outputPath, "utf8").includes("Consolidated results"));
      const job = relay.jobs.get(second.jobId);
      job.lastLongRunAt = Date.now() - 61_000;
      const result = await relay.poll(second.jobId, { waitSec: 6 });
      assert.equal(result.status, "completed");
      assert.match(result.text, /Consolidated results/);
      const finished = spawnSync(process.execPath, [DOORBELL, "--data-dir", root, second.jobId],
        { timeout: 3500, encoding: "utf8" });
      assert.equal(finished.status, 0);
      await until(() => engine.clients.size === 0);
      assert.match(relay.suspendWait(second.jobId).text, /\[ACP_PROCESS_EXITED\].*at most once/);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("result_ack tracks outputVersion so appended background ACP output becomes unread again", { timeout: 15_000 }, async () => {
    const { root, clean } = dirFixture();
    const gateFile = path.join(root, "release-background.gate");
    const engine = makeEngine({ reapIdleMs: 1000, args: ["--gate-file", gateFile] });
    const { relay } = relayFixture(root, engine);
    const conversationId = "conv-wave3a-ack";
    const scope = { action: "recover", cwd: root, conversationId };
    try {
      const first = await ask(relay, root, "background-gated", { conversationId });
      assert.equal(first.status, "completed");
      const completed = snap(root, first.jobId);
      assert.equal(completed.status, "completed");
      assert.equal(completed.outputVersion, 1);

      const ack = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "result_ack" });
      assert.equal(ack.ok, true);
      assert.equal(ack.kind, "result_ack");
      assert.equal(ack.duplicate, false);
      assert.equal(ack.receipts[0].outputVersion, 1);
      const replay = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "result_ack" });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.receipts[0].createdAt, ack.receipts[0].createdAt);

      const accepted = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "user_accept" });
      assert.equal(accepted.ok, true);
      assert.equal(accepted.duplicate, false);
      assert.equal(accepted.receipts[0].kind, "user_accept");
      const acceptedAt = accepted.receipts[0].createdAt;
      const acceptedReplay = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "user_accept" });
      assert.equal(acceptedReplay.duplicate, true);
      assert.equal(acceptedReplay.receipts[0].createdAt, acceptedAt);

      const ackedExact = await relay.sessionAction({ action: "recover", jobId: first.jobId });
      assert.equal(ackedExact.ok, true);
      assert.equal(ackedExact.unreadCount, 0);
      assert.equal(ackedExact.recovered[0].resultUnread, false);
      assert.equal(ackedExact.recovered[0].userAccepted, true);
      const ackedScope = await relay.sessionAction(scope);
      assert.equal(ackedScope.ok, false);
      assert.equal(ackedScope.status, "not_found");

      fs.writeFileSync(gateFile, "release");
      await until(() => (snap(root, first.jobId).outputVersion || 0) > 1);
      const appended = snap(root, first.jobId);
      assert.equal(appended.status, "completed");
      assert.equal(appended.finishedAt, completed.finishedAt);
      assert.match(fs.readFileSync(first.outputPath, "utf8"), /Consolidated results: all checks passed\./);

      const unreadExact = await relay.sessionAction({ action: "recover", jobId: first.jobId });
      assert.equal(unreadExact.ok, true);
      assert.equal(unreadExact.unreadCount, 1);
      assert.equal(unreadExact.recovered[0].resultUnread, true);
      assert.equal(unreadExact.recovered[0].userAccepted, true);
      assert.equal(unreadExact.recovered[0].resultAck.outputVersion, 1);
      const unreadScope = await relay.sessionAction(scope);
      assert.equal(unreadScope.ok, true);
      assert.equal(unreadScope.unreadCount, 1);
      assert.equal(unreadScope.recovered.length, 1);
      assert.equal(unreadScope.recovered[0].jobId, first.jobId);
      assert.equal(unreadScope.recovered[0].resultUnread, true);
      assert.equal(unreadScope.recovered[0].userAccepted, true);

      const reacked = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "result_ack" });
      assert.equal(reacked.ok, true);
      assert.equal(reacked.duplicate, false);
      assert.equal(reacked.receipts[0].outputVersion, appended.outputVersion);
      const reackReplay = await relay.sessionAction({ action: "ack", jobId: first.jobId, kind: "result_ack" });
      assert.equal(reackReplay.duplicate, true);
      assert.equal(reackReplay.receipts[0].outputVersion, appended.outputVersion);
      assert.equal(reackReplay.receipts[0].createdAt, reacked.receipts[0].createdAt);

      const readExact = await relay.sessionAction({ action: "recover", jobId: first.jobId });
      assert.equal(readExact.ok, true);
      assert.equal(readExact.unreadCount, 0);
      assert.equal(readExact.recovered[0].resultUnread, false);
      assert.equal(readExact.recovered[0].userAccepted, true);
      const readScope = await relay.sessionAction(scope);
      assert.equal(readScope.ok, false);
      assert.equal(readScope.status, "not_found");
      const userReceipt = relay.store.getReceipt(first.jobId, "user_accept");
      assert.equal(userReceipt.createdAt, acceptedAt);
      assert.equal(userReceipt.outputVersion, undefined);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("new turns retire the old generation and process exit settles a suspended job", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    const engine = makeEngine();
    const { relay } = relayFixture(root, engine);
    try {
      const first = await ask(relay, root, "background-old");
      const next = await ask(relay, root, "next", { sessionId: first.sessionId });
      assert.equal(next.reused, true);
      assert.match(next.text, /^next\n/);
      assert.doesNotMatch(next.text, /old generation output|untagged late output/);
      assert.equal(relay.getJobDetail(next.jobId).job.outputChars, 4);
      await delay(550);
      assert.doesNotMatch((await relay.poll(first.jobId)).text, /old generation output/);
      assert.doesNotMatch((await relay.poll(next.jobId)).text, /old generation output/);
      assert.doesNotMatch((await relay.poll(next.jobId)).text, /untagged late output/);
      assert.match(relay.suspendWait(first.jobId).text, /latest turn/);

      const standard = await run(engine, root, "untagged");
      assert.equal(standard.text, "standard ACP stream");

      const stopped = await ask(relay, root, "background");
      assert.equal(relay.suspendWait(stopped.jobId).ok, true);
      assert.equal((await relay.stopJob(stopped.jobId)).ok, true);
      for (const persisted of [false, true]) {
        if (persisted) relay.jobs.delete(stopped.jobId);
        const retry = relay.suspendWait(stopped.jobId);
        assert.equal(retry.stopReason, "manual_stop");
        assert.match(retry.text, /\[STOPPED\]/);
        assert.doesNotMatch(retry.text, /ACP_PROCESS_EXITED/);
      }

      const crashing = await ask(relay, root, "background-crash");
      assert.equal(relay.suspendWait(crashing.jobId).ok, true);
      const result = await relay.poll(crashing.jobId, { waitSec: 5 });
      assert.equal(result.status, "failed");
      assert.match(result.text, /ACP_PROCESS_EXITED/);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("consecutive ACP turns without turn IDs isolate active output from unowned notifications", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    const engine = makeEngine();
    const { relay } = relayFixture(root, engine);
    try {
      const first = await ask(relay, root, "untagged-first");
      assert.equal(first.status, "completed");
      assert.match(first.text, /^untagged-first\n/);
      const next = await ask(relay, root, "untagged-next", { sessionId: first.sessionId });
      assert.equal(next.status, "completed");
      assert.equal(next.reused, true);
      assert.match(next.text, /^untagged-next\n/);
      const state = engine.clients.values().next().value;
      await state.request("fixture/barrier", {}, 1000);
      assert.equal(relay.getJobDetail(next.jobId).job.outputChars, "untagged-next".length);
      const firstText = (await relay.poll(first.jobId)).text;
      const nextText = (await relay.poll(next.jobId)).text;
      assert.doesNotMatch(firstText, /untagged-next|untagged output/);
      assert.doesNotMatch(nextText, /untagged-first|untagged output/);
      assert.match(relay.suspendWait(first.jobId).text, /latest turn/);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("clean Git worktree is pruned after graceful ACP exit", { timeout: 15_000 }, async () => {
    const { root, clean } = dirFixture();
    const repo = fs.mkdirSync(path.join(root, "repo"), { recursive: true });
    const exitFile = path.join(root, "exited.json");
    const engine = makeEngine({ args: ["--exit-file", exitFile] });
    const { relay } = relayFixture(root, engine, { allowWorktreeParallelWrite: true });
    const git = (...args) => execFileSync("git", ["-c", "safe.directory=*", ...args], { cwd: repo, timeout: 5000, stdio: "ignore" });
    try {
      git("init");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial");
      const started = await ask(relay, repo, "worktree", { role: "hephaestus", worktree: true, waitSec: 0 });
      const result = await relay.poll(started.jobId, { waitSec: 10 });
      assert.equal(result.status, "completed");
      const exited = JSON.parse(fs.readFileSync(exitFile, "utf8"));
      const { worktree } = snap(root, result.jobId);
      assert.equal(exited.exists, true);
      assert.equal(worktree.pruned, true, JSON.stringify(worktree));
      assert.equal(fs.existsSync(worktree.worktreeRoot), false);
      assert.equal(engine.clients.size, 0);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("isolated-engine rate-limit rotation injects the profile overlay and resumes on that account", { timeout: 10_000 }, async () => {
    const { root, clean } = dirFixture();
    // Pool A #50: Qoder is barred from Oracle; rotation is now verified on opencode, an
    // allowlisted isolated engine (xdg-config env overlay instead of Qoder's argv overlay).
    // Every rotation/overlay/resume assertion below is unchanged in substance.
    const engine = makeEngine({ id: "opencode" });
    const { relay, cooldownCalls } = relayFixture(root, engine);
    relay.store.getCliAccountProfiles = () => [{ id: "default" }, { id: "secondary" }];
    try {
      const result = await ask(relay, root, "rotate");
      assert.equal(result.status, "completed");
      assert.match(result.text, /secondary/);
      assert.equal(cooldownCalls[0]?.[1]?.accountScope, "opencode::default");
      assert.equal(cooldownCalls[0]?.[1]?.reason, "quota_depleted");
      assert.equal(engine.clients.size, 2);
      const next = await ask(relay, root, "rotate", { sessionId: result.sessionId });
      assert.equal(next.reused, true);
      assert.match(next.text, /secondary/);
    } finally {
      await relay.shutdown();
      clean();
    }
  });

  await test("Codex rejects zero output and retains the complete result with a rolling preview", { timeout: 5000 }, async () => {
    async function turn(deltas, activity) {
      const engine = { activeTurns: new Map(), turnListeners: new Map(), stderrRing: [] };
      const ctx = {
        ensureThread: async () => ({ sessionId: "test-thread" }),
        setActiveTurnId() {},
        async request() {
          const notify = engine.turnListeners.get("test-thread");
          for (const delta of deltas) notify({ method: "item/agentMessage/delta", params: { itemId: "msg", delta } });
          notify({ method: "turn/completed", params: { turn: { status: "completed", items: [] } } });
          return { turn: { id: "test-turn" } };
        },
      };
      return runCodexTurn(engine, ctx, { role: "oracle", prompt: "fixture", onActivity: activity });
    }
    await assert.rejects(turn([]), /EMPTY_TURN/);
    const events = [];
    const result = await turn(["x".repeat(12_500), "latest"], (event) => events.push(event));
    assert.equal(result.text.length, 12_506);
    assert.equal(events.at(-1).outputChars, 12_506);
    assert.equal(events.at(-1).detail.length, 12_000);
    assert.match(events.at(-1).detail, /latest$/);
  });
}
