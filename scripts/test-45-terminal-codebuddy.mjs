// Pool A #45 item 5: audited Oracle read-only terminal + CodeBuddy complete final answer.
// Run: node --test --test-timeout=60000 scripts/test-45-terminal-codebuddy.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  decideOraclePermission,
  descriptorSupportsReadOnlyTerminal,
  isAuditedReadOnlyCommand,
  isShellPermission,
  requestedShellCommand,
} from "../src/engines/acp-base/permissions.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

const MOCK = `
import readline from "node:readline";
const args = process.argv.slice(2);
const mode = args[0] || "";
const sid = "ses_cb_1";
let promptId = null;
let permissionId = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const update = (payload) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: payload } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock CodeBuddy", version: "1.0.0" } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
  if (msg.method === "session/load") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/set_mode") return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  if (msg.method === "session/set_config_option") return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  if (msg.id === 9000) {
    const outcome = msg.result?.outcome || {};
    update({ sessionUpdate: "agent_message", content: [{ type: "text", text: "PERM=" + outcome.outcome + ":" + (outcome.optionId || "") }] });
    return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: mode === "--exit-plan" ? "cancelled" : "end_turn" } });
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    if (mode === "--complete") {
      update({ sessionUpdate: "agent_message_chunk", messageId: "intro", content: { type: "text", text: "I will inspect first. " } });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "read", kind: "read", rawInput: { path: "a.txt" } });
      update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: "ok" });
      update({ sessionUpdate: "agent_message", content: [
        { type: "text", text: "FINAL ANSWER: " },
        { type: "text", text: "complete and visible." },
      ] });
      return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
    if (mode === "--content-array") {
      update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: [
        { type: "text", text: "ARRAY " }, { type: "text", text: "FINAL" },
      ] });
      return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
    if (mode === "--narration-only") {
      update({ sessionUpdate: "agent_thought_chunk", messageId: "th", content: { type: "text", text: "I am thinking." } });
      return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    }
    if (mode === "--exit-plan") {
      update({ sessionUpdate: "tool_call", toolCallId: "tc-exit", title: "ExitPlanMode", kind: "switch_mode", rawInput: {} });
      permissionId = 9000;
      return send({ jsonrpc: "2.0", id: 9000, method: "session/request_permission", params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc-exit", title: "ExitPlanMode", kind: "switch_mode", rawInput: {} },
        options: [{ optionId: "allow-1", kind: "allow_once" }, { optionId: "reject-1", kind: "reject_once" }],
      } });
    }
    if (mode === "--terminal" || mode === "--terminal-write") {
      const command = mode === "--terminal" ? "git diff HEAD" : "rm -rf /";
      permissionId = 9000;
      return send({ jsonrpc: "2.0", id: 9000, method: "session/request_permission", params: {
        sessionId: sid,
        toolCall: { toolCallId: "tc", title: "Terminal", kind: "execute", rawInput: { command } },
        options: [{ optionId: "allow-1", kind: "allow_once" }, { optionId: "reject-1", kind: "reject_once" }],
      } });
    }
    update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "plain answer" } });
    return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`;

function fixture(t) {
  const root = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(root, "astand-45-terminal-"));
  const mockPath = path.join(dir, "mock-codebuddy.mjs");
  fs.writeFileSync(mockPath, MOCK, "utf8");
  const cwd = path.join(dir, "cwd");
  fs.mkdirSync(cwd);
  t.after(async () => {
    // Windows may still be releasing the just-exited ACP child's cwd. Limit the retry
    // to this one verified fixture; a persistent open handle must still fail the test.
    assert.equal(path.dirname(fs.realpathSync(dir)), root);
    assert.match(path.basename(dir), /^astand-45-terminal-[A-Za-z0-9]+$/);
    await fs.promises.rm(dir, { recursive:true, force:true, maxRetries:6, retryDelay:120 });
    assert.equal(fs.existsSync(dir), false);
  });
  return { dir, cwd, mockPath };
}

function descriptor(mockPath, extraArgs, overrides = {}) {
  return {
    id: "codebuddy",
    labelEn: "CodeBuddy",
    protocol: "acp",
    command: process.execPath,
    args: [mockPath, ...extraArgs],
    readOnlyMode: "plan",
    writeMode: "build",
    capabilities: { streaming: true, models: true, sessions: true, tools: true, permissions: true, readOnlyTerminal: true },
    ...overrides,
  };
}

const resolver = () => ({ command: process.execPath });

async function runMock(t, { args = [], overrides = {} } = {}) {
  const { cwd, mockPath } = fixture(t);
  const descriptorValue = descriptor(mockPath, args, overrides);
  const engine = new UniversalAcpEngine(descriptorValue, (value) => resolver(value));
  try {
    return await engine.runTurn({
      cwd, role:"oracle",sandbox:"read-only", model: { modelName: "codebuddy-fixture" }, prompt: "inspect",
      idleTimeoutMs: 10_000, absoluteTimeoutMs: 12_000,
    });
  } finally {
    // Always settle the child process, including when the turn rejects with EMPTY_TURN.
    await Promise.race([engine.shutdown(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  }
}

test("read-only terminal allowlist covers inspection and rejects writes/arbitrary shells", () => {
  for (const command of [
    "git diff", "git diff --stat HEAD", "git status --porcelain", "git log --oneline -5",
    "git show HEAD:src/a.mjs", "git branch --show-current", "git branch -a", "git tag -l",
    "git remote -v", "git rev-parse HEAD", "git grep TODO", "ls -la", "cat src/a.mjs",
    "rg TODO src", "find src -name SKILL.md", "diff -u a b",
    "head -n 20 f", "wc -l f", "tree -L 2 src", "stat f", "file f", "cmp a b",
  ]) {
    assert.equal(isAuditedReadOnlyCommand(command), true, command);
  }
  // Attached arguments, redirections, substitutions, env overrides, absolute paths and any
  // command family that can invoke a program or change state are refused.
  for (const command of [
    "sed -i.bak s/a/b/ f", "sed --in-place=.bak s/a/b/ f", "sort -oout f",
    "rg --pre x y", "fd -x rm", "git grep -Ofoo x", "git help --web", "tree -o out",
    "rm -rf /", "bash -c ls", "find . -exec rm {} ;", "env FOO=1 ls", "git diff --output=x",
    "git -c core.pager=cat diff", "git diff > out", "FOO=1 ls", "cat /etc/shadow",
    "cat ../../etc/passwd", "ls C:\\x", "ls ~", "sed -i s/a/b/ f", "sort -o f g",
    "git branch -D main", "git config user.name x", "git diff --ext-diff", "git log --output=x",
    "git show --textconv", "git tag -d v1", "git remote add origin x", "git grep -O x",
    "git diff --pre", "fd -x", "rg --pre", "tree -o", "ls -i=", "cat -A=", "head -n5 f",
    "tail -c10 f", "wc -l5", "git diff --unified5", "git log -p5", "ls --nonsense",
    "git worktree list", "git checkout main", "git stash", "git reset", "rg -r x y",
    "sed -n 1,20p src/a.mjs",
  ]) {
    assert.equal(isAuditedReadOnlyCommand(command), false, command);
  }
  assert.equal(isShellPermission({ toolCall: { kind: "execute", title: "Terminal" } }), true);
  assert.equal(isShellPermission({ toolCall: { kind: "read", title: "Read file" } }), false);
  assert.equal(requestedShellCommand({ toolCall: { rawInput: { command: "git diff" } } }), "git diff");
  assert.equal(requestedShellCommand({ toolCall: { rawInput: '{"command":"git status"}' } }), "git status");
});

test("permission decisions allow only audited terminal commands for supported engines", () => {
  const options = [{ optionId: "allow-1", kind: "allow_once" }, { optionId: "reject-1", kind: "reject_once" }];
  const params = (command) => ({ toolCall: { kind: "execute", title: "Terminal", rawInput: { command } } });
  const supported = { readOnlyMode: "read-only", capabilities: { readOnly: true, readOnlyTerminal: true } };
  assert.equal(descriptorSupportsReadOnlyTerminal(supported), true);
  assert.equal(descriptorSupportsReadOnlyTerminal({ readOnlyMode: "", capabilities: {} }), false);
  assert.equal(descriptorSupportsReadOnlyTerminal({ readOnlyMode: "plan", capabilities: { readOnlyTerminal: false } }), false);
  // A "default" mode is not an enforced read-only contract, so no terminal may be granted.
  assert.equal(descriptorSupportsReadOnlyTerminal({ readOnlyMode: "default", capabilities: { readOnlyTerminal: true } }), false);
  assert.equal(descriptorSupportsReadOnlyTerminal({ readOnlyMode: "plan", capabilities: { readOnlyTerminal: true } }), true);

  const read = decideOraclePermission(supported, "read-only", options, params("git diff"));
  assert.equal(read.allowed, true);
  assert.equal(read.option.optionId, "allow-1");
  assert.equal(read.reason, "read_only_terminal");
  assert.equal(read.command, "git diff");

  const write = decideOraclePermission(supported, "read-only", options, params("rm -rf /"));
  assert.equal(write.allowed, false);
  assert.equal(write.option.optionId, "reject-1");
  assert.equal(write.reason, "read_only_terminal_not_allowlisted");

  const unsupported = decideOraclePermission({ readOnlyMode: "", capabilities: {} }, "read-only", options, params("git diff"));
  assert.equal(unsupported.allowed, false);
  assert.equal(unsupported.reason, "read_only_terminal_unsupported");

  const noCommand = decideOraclePermission(supported, "read-only", options, { toolCall: { kind: "execute", title: "Terminal" } });
  assert.equal(noCommand.allowed, false);
  assert.equal(noCommand.reason, "read_only_terminal_unverifiable");

  const readTool = decideOraclePermission(supported, "read-only", options, { toolCall: { kind: "read", title: "Read" } });
  assert.equal(readTool.allowed, true);
  const writeTool = decideOraclePermission(supported, "read-only", options, { toolCall: { kind: "edit", title: "Edit file" } });
  assert.equal(writeTool.allowed, false);
  assert.equal(writeTool.reason, "write_tool");
  // A write claim is refused even when the command itself would look harmless.
  const writeClaim = decideOraclePermission(supported, "read-only", options, {
    toolCall: { kind: "write", title: "Write file", rawInput: { command: "git diff" } },
  });
  assert.equal(writeClaim.allowed, false);
  assert.equal(writeClaim.reason, "write_tool");
  // A "read" tool that asks to execute a command is a metadata/behaviour conflict.
  const conflict = decideOraclePermission(supported, "read-only", options, {
    toolCall: { kind: "read", title: "Read file", rawInput: { command: "rm -rf /" } },
  });
  assert.equal(conflict.allowed, false);
  assert.equal(conflict.reason, "metadata_conflict");
  // The engine must explicitly claim an enforced read-only terminal mode.
  const notClaimed = decideOraclePermission({ readOnlyMode: "plan", capabilities: {} }, "read-only", options, params("git diff"));
  assert.equal(notClaimed.allowed, false);
  assert.equal(notClaimed.reason, "read_only_terminal_unsupported");
  const writer = decideOraclePermission(supported, "hephaestus", options, params("rm -rf /"));
  assert.equal(writer.allowed, true, "Hephaestus keeps its write permission");
});

test("CodeBuddy uses the complete visible final answer and rejects write terminals", { timeout: 60_000 }, async (t) => {
  const complete = await runMock(t, { args: ["--complete"] });
  assert.equal(complete.text, "FINAL ANSWER: complete and visible.");
  assert.equal(complete.text.includes("I will inspect first."), false);

  const array = await runMock(t, { args: ["--content-array"] });
  assert.equal(array.text, "ARRAY FINAL");

  await assert.rejects(runMock(t, { args: ["--narration-only"] }), /EMPTY_TURN/);
});

test("only CodeBuddy gains the complete-answer behaviour; other engines keep the chunk contract", { timeout: 60_000 }, async (t) => {
  const { cwd, mockPath } = fixture(t);
  // The same mock emits an `agent_message` update. A non-CodeBuddy engine must ignore it.
  const descriptorValue = {
    ...descriptor(mockPath, ["--complete"]),
    id: "opencode",
    labelEn: "OpenCode",
  };
  const engine = new UniversalAcpEngine(descriptorValue, () => ({ command: process.execPath }));
  let result;
  try {
    result = await engine.runTurn({
      cwd, role: "oracle", model: { modelName: "opencode-fixture" }, prompt: "inspect",
      idleTimeoutMs: 10_000, absoluteTimeoutMs: 12_000,
    });
  } finally {
    await Promise.race([engine.shutdown(), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  }
  assert.equal(result.text, "I will inspect first.",
    "a non-CodeBuddy engine only keeps the original agent_message_chunk text");
  assert.equal(result.text.includes("FINAL ANSWER"), false);
});

test("CodeBuddy explicit read-only terminal permission is allowed for git diff and audited; unsafe/unsupported is rejected", { timeout: 60_000 }, async (t) => {
  const allowed = await runMock(t, { args: ["--terminal"] });
  assert.match(allowed.text, /PERM=selected:allow-1/);
  assert.equal(allowed.permissionAudit.some((entry) =>
    entry.allowed && entry.reason === "read_only_terminal" && entry.command === "git diff HEAD"), true);

  const rejected = await runMock(t, { args: ["--terminal-write"] });
  assert.match(rejected.text, /PERM=selected:reject-1/);
  assert.equal(rejected.permissionAudit.some((entry) =>
    !entry.allowed && entry.reason === "read_only_terminal_not_allowlisted"), true);

  // Pool A #50 upgrade: an engine without an enforced read-only mode no longer reaches a
  // terminal decision at all — #configureSession refuses the undeclared/default mode with
  // [READ_ONLY_MODE_REJECTED] before session/prompt, which is strictly stronger than the old
  // reject-at-permission behaviour. The permission-layer deny above still covers descriptors
  // that claim a terminal without an enforced mode.
  await assert.rejects(
    runMock(t, { args: ["--terminal"], overrides: { readOnlyMode: "default" } }),
    /\[READ_ONLY_MODE_REJECTED\]/,
  );
});

test("explicit sandbox ExitPlanMode is rejected and upstream cancelled is gracefully labelled", { timeout: 60_000 }, async (t) => {
  const res = await runMock(t, { args: ["--exit-plan"] });
  assert.equal(res.permissionAudit.some((entry) =>
    !entry.allowed && String(entry.tool || "").includes("ExitPlanMode")), true,
    `ExitPlanMode must be rejected in read-only mode: ${JSON.stringify(res.permissionAudit)}`);
  assert.equal(res.interrupted, true);
  assert.equal(res.upstreamCancelled, true);
  assert.equal(res.stopReason, "upstream_cancelled_exit_plan");
  assert.ok(res.interruptReason && res.interruptReason.includes("ExitPlanMode"),
    `interruptReason must explain the ExitPlanMode block: ${res.interruptReason}`);
});
