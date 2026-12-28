/**
 * Scenario: the ACP engine — model discovery, effort mapping and the streamed
 * activity contract.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AcpEngine,
  parseAcpEffortOptions,
  parseAcpModelOptions,
  resolveAcpEffortCandidates,
  sanitizeConstrainedLangOutput,
} from "../../../src/engines/acp.mjs";
import { normalizeCwd } from "../../../src/engines/universal-acp/env.mjs";
import { RelayStore } from "../../../src/core/store.mjs";
import { ROOT } from "../../fixtures/paths.mjs";

export function runAcpModelDiscovery() {
  const configOptions = [
    {
      id: "reasoning_effort",
      category: "thought_level",
      options: [{ value: "high", name: "High" }],
    },
    {
      id: "model",
      category: "model",
      options: [
        {
          group: "deepseek-official",
          name: "DeepSeek",
          options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" }],
        },
        {
          group: "deepseek-account",
          name: "DeepSeek Account",
          options: [
            { value: '["deepseek-account","deepseek-flash"]', name: "deepseek-V4.1-Flash" },
            {
              value: '["deepseek-account","deepseek-v4-pro"]',
              name: "DeepSeek-V4-Pro",
              description: "Flagship reasoning model",
            },
          ],
        },
      ],
    },
  ];
  const parsed = parseAcpModelOptions(configOptions);
  assert.deepEqual(parsed.map((model) => model.id), [
    "dsh:deepseek-account:deepseek-flash",
    "dsh:deepseek-account:deepseek-v4-pro",
  ]);
  assert.ok(parsed.every((model) => model.providerId === "deepseek-account"), "must only extract deepseek-account models");
  assert.ok(!parsed.some((model) => model.providerId === "deepseek-official"), "must ignore deepseek-official models");
  const pro = parsed[1];
  assert.equal(pro.name, "DeepSeek-V4-Pro");
  assert.equal(pro.displayName, "DeepSeek-V4-Pro");
  assert.equal(pro.modelName, "deepseek-v4-pro");
  assert.equal(pro.channelName, "DeepSeek Account");
  assert.equal(pro.authType, "account");
  assert.equal(pro.readonly, true);
  assert.equal(pro.source, "dsh");
  assert.equal(pro.mode, "api");
  assert.equal(pro.engine, "deepseek-harness");
  assert.equal(pro.baseUrl, "");
  assert.equal(pro.apiKey, "");
  assert.equal(pro.description, "Flagship reasoning model");

  // Malformed / absent input never throws and never yields partial entries.
  assert.deepEqual(parseAcpModelOptions(null), []);
  assert.deepEqual(parseAcpModelOptions([]), []);
  assert.deepEqual(parseAcpModelOptions([{ id: "model", options: [] }]), []);
  assert.deepEqual(
    parseAcpModelOptions([{ id: "model", options: [{ group: "deepseek-account", options: [{ value: "not-json" }] }] }]),
    []
  );

  // Account models are not written to static ~/.dsh/ config, so the store must resolve them by id.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-dsh-dynamic-"));
  try {
    const store = new RelayStore(dir);
    const dynamic = store.getModelById("dsh:deepseek-account:deepseek-v4-pro");
    assert.equal(dynamic.id, "dsh:deepseek-account:deepseek-v4-pro");
    assert.equal(dynamic.modelName, "deepseek-v4-pro");
    assert.equal(dynamic.providerId, "deepseek-account");
    assert.equal(dynamic.engine, "deepseek-harness");
    assert.equal(dynamic.source, "dsh");
    assert.equal(dynamic.readonly, true);
    assert.equal(dynamic.authType, "account");
    assert.equal(dynamic.baseUrl, "");
    assert.equal(dynamic.apiKey, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Dynamic reasoning_effort mapping: 3-tier low/high/max vs standard 4-tier off/low/medium/high.
  const threeTier = parseAcpEffortOptions([
    { id: "reasoning_effort", options: [{ value: "off" }, { value: "low" }, { value: "high" }, { value: "max" }] },
  ]);
  assert.deepEqual(threeTier, ["off", "low", "high", "max"]);
  assert.deepEqual(resolveAcpEffortCandidates("off", threeTier), ["low", "high", "max"],
    "legacy off normalises to low and never selects the upstream off tier");
  assert.deepEqual(resolveAcpEffortCandidates("low", threeTier), ["low", "high", "max"]);
  assert.deepEqual(resolveAcpEffortCandidates("medium", threeTier), ["high", "max"],
    "medium climbs to the nearest advertised tiers above, never back down to low/off");
  assert.deepEqual(resolveAcpEffortCandidates("high", threeTier), ["high", "max"]);

  const fourTier = parseAcpEffortOptions([
    { id: "reasoning_effort", options: [{ value: "off" }, { value: "low" }, { value: "medium" }, { value: "high" }] },
  ]);
  assert.deepEqual(resolveAcpEffortCandidates("low", fourTier), ["low", "medium", "high"]);
  assert.deepEqual(resolveAcpEffortCandidates("medium", fourTier), ["medium", "high"]);
  assert.deepEqual(resolveAcpEffortCandidates("high", fourTier), ["high"]);
  assert.equal(parseAcpEffortOptions([]), null);

  console.log("ACP DeepSeek Account model discovery, dynamic effort mapping & dsh id resolution PASSED.");
}

export async function runAcpActivity() {
  const engine = new AcpEngine();
  const listeners = new Map();
  const sessionId = "fixture-acp";
  const rawProfile = `default::custom::::::${crypto.createHash("sha256").update("").digest("hex").slice(0, 16)}::workspace-write`;
  const profile = JSON.stringify([rawProfile, normalizeCwd(ROOT).key]);
  let seenReasoningEffort = "";
  engine.clients.set(profile, {
    proc: { pid: 99999, killed: false, exitCode: null, signalCode: null },
    initialized: true,
    closing: null,
    inUse: 0,
    pending: new Map(),
    reapIdleMs: 900_000,
    loadedSessions: new Set([sessionId]),
    sessionRoles: new Map(),
    listeners,
    async request(method, params) {
      if (method === "session/set_config_option") {
        if (params?.configId === "reasoning_effort") seenReasoningEffort = params.value;
        return [];
      }
      assert.equal(method, "session/prompt");
      const emit = (sessionUpdate, fields) => listeners.get(sessionId)({
        method: "session/update", params: { update: { sessionUpdate, ...fields } },
      });
      const chunk = (messageId, text) => emit("agent_message_chunk", { messageId, content: { text } });
      chunk("intro", "I’ll check the gateway.");
      emit("tool_call", { title: "pwsh", toolCallId: "cmd", rawInput: { command: "npm run check" } });
      emit("tool_call_update", { toolCallId: "cmd", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: "fixture stdout" } }] });
      emit("tool_call_update", { toolCallId: "cmd", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "fixture stdout\nfixture stderr\n[exit code: 1]" } }] });
      chunk("final", "The check finished.\n\n");
      chunk("final", "One assertion failed.");
      return { usage: { inputTokens: 25, cachedInputTokens: 0, outputTokens: 12 } };
    },
  });
  const events = [];
  const result = await engine.runTurn({ cwd: ROOT, role: "oracle", effort: "high", prompt: "Check gateway", existingSessionId: sessionId,
    onActivity: (event) => events.push(event) });
  assert.equal(seenReasoningEffort, "high");
  const final = events.filter((event) => event.kind === "output").at(-1);
  assert.equal(final.title, "One assertion failed.");
  assert.equal(final.detail, "The check finished.\n\nOne assertion failed.");
  assert.equal(final.status, "done");
  assert.equal(result.text, final.detail);
  assert.equal(new Set(events.filter((event) => event.kind === "output").map((event) => event.id)).size, 2);
  const cmd = events.findLast((event) => event.id === "cmd");
  assert.equal(cmd.exitCode, 1);
  assert.equal(cmd.status, "error");
  assert.equal(cmd.detail, "$ npm run check\n\nfixture stdout\nfixture stderr");

  // Verify Windows ConstrainedLanguage false-positive exitCode 1 sanitization
  const fakeErr =
    "HOSTNAME=debian\n[stderr] Cannot create type. Only core types are supported in this language mode.\n" +
    "At line:1 char:1\n+ [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n" +
    "    + FullyQualifiedErrorId : CannotCreateTypeConstrainedLanguage\n";
  const cleaned = sanitizeConstrainedLangOutput(fakeErr, 1);
  assert.equal(cleaned.exitCode, 0);
  assert.equal(cleaned.falsePositiveCleared, true);
  assert.equal(cleaned.output, "HOSTNAME=debian");
  const realErr = `${fakeErr}\nCommandNotFoundException: badcmd\n`;
  assert.equal(sanitizeConstrainedLangOutput(realErr, 1).exitCode, 1);

  // Verify max_tokens truncation warning + non-zero thought duration
  const truncEvents = [];
  engine.clients.get(profile).request = async (method) => {
    if (method === "session/set_config_option") return [];
    const emit = (sessionUpdate, fields) => listeners.get(sessionId)({
      method: "session/update", params: { update: { sessionUpdate, ...fields } },
    });
    emit("agent_thought_chunk", { messageId: "t1", content: { text: "Checking limits..." } });
    emit("agent_message_chunk", { messageId: "m1", content: { text: "Partial report line 1" } });
    return { stopReason: "max_tokens", usage: { inputTokens: 100, cachedInputTokens: 90, outputTokens: 16384 } };
  };
  const truncRes = await engine.runTurn({ cwd: ROOT, role: "oracle", effort: "high", prompt: "Long report", existingSessionId: sessionId,
    onActivity: (event) => truncEvents.push(event) });
  assert.equal(truncRes.truncated, true);
  assert.ok(truncRes.text.includes("Output truncated"), "Missing max_tokens truncation notice");
  const thoughtDone = truncEvents.findLast((event) => event.kind === "thought" && event.status === "done");
  assert.ok(thoughtDone && thoughtDone.durationSec > 0, `Expected non-zero thought duration, got ${thoughtDone?.durationSec}`);

  console.log("ACP streamed prose, ConstrainedLanguage sanitizer, max_tokens guard and command exit status PASSED.");
}
