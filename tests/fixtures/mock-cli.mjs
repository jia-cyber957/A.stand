/**
 * Mock CLI fixtures.
 *
 * Contains the deterministic Codex app-server stub used by the E2E suite and
 * the fake npm-upgrade child used by the update suite. Both are pure fixtures:
 * they never touch the network and never touch the real user profile.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { PassThrough } from "node:stream";

/**
 * Deterministic Codex app-server stub.
 *
 * It speaks just enough of the Codex JSON-RPC protocol for the E2E suite:
 * initialize / model list / rate limits / thread start-resume / turn start /
 * review start / steer / interrupt / delete.
 */
export async function runCodexFixture() {
  if (process.argv.includes("--version")) {
    console.log("codex-cli 0.1.0");
    return;
  }
  const threadPath = path.join(process.env.CODEX_HOME, "fixture-thread.json");
  const send = (message) => console.log(JSON.stringify(message));
  const model = "fixture-codex";
  const waitingTurns = new Map();
  const loadThreads = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(threadPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
    return {};
  };
  const saveThreads = (threads) => fs.writeFileSync(threadPath, JSON.stringify(threads));
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = (result) => send({ id, result });
    switch (method) {
      case "initialize":
        reply({ userAgent: "codex/0.1.0" });
        break;
      case "model/list":
        reply({ data: [{ model, isDefault: true }, { model: "fixture-codex-fast" }] });
        break;
      case "account/rateLimits/read":
        reply({ rateLimits: { planType: "test", primary: { usedPercent: 12, windowDurationMins: 300 } } });
        break;
      case "thread/start": {
        const brief = fs.readFileSync(path.join(params.cwd, "brief.md"), "utf8");
        const threads = loadThreads();
        const threadId = `fixture-thread-${crypto.randomUUID().slice(0, 8)}`;
        const thread = {
          id: threadId,
          codeword: brief.match(/Codeword: (\S+)/)[1],
          turns: 0,
          developerInstructions: params.developerInstructions,
          prompts: [],
        };
        threads[threadId] = thread;
        saveThreads(threads);
        reply({ thread: { id: thread.id }, model });
        break;
      }
      case "thread/resume":
      case "turn/start": {
        const threads = loadThreads();
        const thread = threads[params.threadId];
        assert.ok(thread, `Unknown fixture threadId: ${params.threadId}`);
        if (method === "thread/resume") {
          assert.equal(params.developerInstructions, undefined);
          reply({ thread: { id: thread.id }, model });
          break;
        }
        const turn = { id: `fixture-turn-${++thread.turns}`, status: "completed" };
        const prompt = params.input?.[0]?.text;
        thread.prompts.push(prompt);
        saveThreads(threads);
        reply({ turn });
        const notify = (m, fields) => send({ method: m, params: { threadId: thread.id, ...fields } });
        const reasoning = { id: "reason-1", type: "reasoning", summary: [], content: [] };
        notify("item/started", { item: reasoning });
        notify("item/reasoning/textDelta", { itemId: reasoning.id, delta: "raw reason" });
        notify("item/reasoning/summaryTextDelta", { itemId: reasoning.id, summaryIndex: 0, delta: "Check " });
        notify("item/reasoning/summaryTextDelta", { itemId: reasoning.id, summaryIndex: 0, delta: "the brief." });
        notify("item/completed", { item: reasoning });
        if (prompt.endsWith("Fixture interrupt")) {
          waitingTurns.set(thread.id, turn.id);
          break;
        }
        if (prompt.endsWith("Fixture failure")) {
          notify("turn/completed", { turn: { ...turn, status: "failed", error: "fixture failure" } });
          break;
        }
        const command = { id: "cmd-1", type: "commandExecution", command: "pwsh: npm run check" };
        notify("item/started", { item: command });
        notify("item/commandExecution/outputDelta", { itemId: command.id, delta: "fixture stdout" });
        notify("item/completed", { item: { ...command, status: "failed", exitCode: 1 } });
        const file = { id: "edit-1", type: "fileChange", changes: [{ path: "C:\\fixture\\brief.md", diff: "--- a/brief.md\n+++ b/brief.md\n@@ -1 +1,2 @@\n-old\n+new\n+second" }] };
        notify("item/started", { item: file });
        notify("item/completed", { item: { ...file, status: "completed" } });
        const message = { id: "message-1", type: "agentMessage", text: "" };
        notify("item/started", { item: message });
        notify("item/agentMessage/delta", { itemId: message.id, delta: thread.codeword });
        notify("item/completed", { item: { ...message, text: thread.codeword } });
        notify("thread/tokenUsage/updated", {
          tokenUsage: { last: { inputTokens: 100, cachedInputTokens: thread.turns > 1 ? 90 : 0, outputTokens: 5 } },
        });
        notify("turn/completed", { turn });
        break;
      }
      case "review/start": {
        const threads = loadThreads();
        const thread = threads[params.threadId];
        assert.ok(thread, `Unknown fixture threadId: ${params.threadId}`);
        const turnId = `fixture-review-${++thread.turns}`;
        saveThreads(threads);
        reply({ reviewThreadId: thread.id, turn: { id: turnId, status: "completed" } });
        const notify = (m, fields) => send({ method: m, params: { threadId: thread.id, ...fields } });
        notify("item/completed", { item: { type: "exitedReviewMode", review: `Review OK (${thread.codeword})` } });
        // Real Codex app-server drops the review sub-agent `TokenCount`, so it never emits
        // `thread/tokenUsage/updated` for a review turn. The fixture must not fabricate one.
        notify("turn/completed", { turn: { id: turnId, status: "completed" } });
        break;
      }
      case "thread/read":
        // `thread/read` replays the parent thread's stale usage and must never backfill a review.
        send({ id, error: { message: "thread/read is forbidden: review usage must never be backfilled" } });
        break;
      case "turn/steer":
        reply({ ok: true });
        break;
      case "turn/interrupt": {
        const { threadId, turnId } = params;
        assert.equal(turnId, waitingTurns.get(threadId));
        waitingTurns.delete(threadId);
        reply({});
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
        break;
      }
      case "thread/delete": {
        const threads = loadThreads();
        if (params?.threadId) {
          delete threads[params.threadId];
          saveThreads(threads);
        } else {
          fs.rmSync(threadPath, { force: true });
        }
        reply({});
        break;
      }
      default:
        send({ id, error: { message: `Unexpected Codex fixture request: ${method}` } });
    }
  }
}

/**
 * Build the isolated engine homes used by the E2E daemon:
 * a DeepSeek Harness config fixture plus a fake Codex app-server launcher.
 *
 * `entryScript` must point at the CLI entry that re-enters the fixture mode
 * (`node <entryScript> --codex-fixture`).
 */
export function prepareEngineFixtures(tmpData, entryScript) {
  const dshHome = path.join(tmpData, "dsh-fixture");
  fs.mkdirSync(dshHome);
  const dshConfig = JSON.stringify({
    providers: {
      "fixture-relay": { baseUrl: "https://dsh.example/v1", apiKey: "sk-dsh-fixture-3333", models: ["dsh-alpha", "dsh-beta"] },
    },
  });
  const dshConfigPath = path.join(dshHome, "settings.json");
  fs.writeFileSync(dshConfigPath, dshConfig);
  const liveHome = process.env.AGENT_RELAY_E2E_CODEX_HOME;
  if (liveHome) {
    assert.notEqual(
      path.resolve(liveHome).toLowerCase(),
      path.join(os.homedir(), ".codex").toLowerCase(),
      "Use an isolated Codex home for live E2E"
    );
    return { engineEnv: { DSH_HOME: dshHome, CODEX_HOME: liveHome }, dshConfigPath, dshConfig };
  }

  const codexHome = path.join(tmpData, "codex-fixture");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ auth_mode: "api_key", OPENAI_API_KEY: "sk-fixture-test-only" })
  );
  const windows = process.platform === "win32";
  const launcher = path.join(codexHome, windows ? "codex.cmd" : "codex");
  const command = `"${process.execPath}" "${entryScript}" --codex-fixture`;
  fs.writeFileSync(
    launcher,
    windows ? `@echo off\r\nchcp 65001 >nul\r\n${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`,
    { mode: 0o755 }
  );
  const engineEnv = {
    DSH_HOME: dshHome,
    CODEX_HOME: codexHome,
    HOME: tmpData,
    USERPROFILE: tmpData,
    APPDATA: tmpData,
    LOCALAPPDATA: tmpData,
    XDG_CONFIG_HOME: tmpData,
    XDG_DATA_HOME: tmpData,
    PATH: [codexHome, ...(windows ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32")] : ["/usr/bin", "/bin"])].join(path.delimiter),
  };
  return { engineEnv, dshConfigPath, dshConfig };
}

/** A fake `npm install` child process for the CLI upgrade queue tests. */
export function fakeUpgradeChild({ code = 0, delayMs = 5, hang = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.pid = 500_000 + Math.floor(Math.random() * 10_000);
  proc.kill = () => true;
  if (!hang) setTimeout(() => proc.emit("close", code, null), delayMs);
  return proc;
}

/** Fake `killTree` implementation: the child is always gone afterwards. */
export async function fakeKillTree(proc) {
  proc.kill?.();
  proc.emit("close", null, "SIGTERM");
  return { exited: true, verified: true };
}
