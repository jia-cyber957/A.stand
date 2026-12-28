/**
 * Scenario: role custom rules + the mapped-drive sandbox hint.
 *
 * The default role rules ship with the product, they are persisted and
 * clamped, and the Turn-1 prompt injection must only happen for a real
 * custom rule block.
 */
import assert from "node:assert/strict";
import { applyTurn1CustomRules, formatMappedDriveSandboxHint } from "../../../src/core/orchestrator.mjs";
import { RelayStore } from "../../../src/core/store.mjs";

export function runRoleSettingsAndMappedDriveHint(dataDir) {
  const store = new RelayStore(dataDir);
  const defaults = Object.fromEntries(["oracle", "hephaestus"].map((role) => [role, store.getRoleConfig(role).customRules]));
  for (const rule of Object.values(defaults)) assert.match(rule, /命令失败先查原因再重试/);
  assert.match(defaults.oracle, /优先独立审查与诊断.*授权/);
  assert.match(defaults.hephaestus, /只改工单明确列出的文件/);
  const oldRules = defaults.oracle.split("\n").slice(0, -1).join("\r\n");
  store.updateTopSettings({ roles: { oracle: { customRules: oldRules }, hephaestus: { customRules: "" } } });
  const migrated = new RelayStore(dataDir);
  assert.equal(migrated.getRoleConfig("oracle").customRules, defaults.oracle);
  assert.equal(migrated.getRoleConfig("hephaestus").customRules, "");
  const oracleRules = "Read the task brief first.\nCite relevant files.";
  store.updateTopSettings({
    roles: { oracle: { customRules: oracleRules }, hephaestus: { customRules: "x".repeat(4001) } },
  });
  const reloaded = new RelayStore(dataDir);
  assert.equal(reloaded.getRoleConfig("oracle").customRules, oracleRules);
  assert.equal(reloaded.getRoleConfig("hephaestus").customRules, "x".repeat(4000));

  const prompt = "Read the brief.";
  assert.equal(
    applyTurn1CustomRules(prompt, ` ${oracleRules} \n`, true),
    `[Role Custom Rules]\n${oracleRules}\n[/Role Custom Rules]\n\n${prompt}`,
  );
  assert.equal(applyTurn1CustomRules(prompt, oracleRules, false), prompt);
  assert.equal(applyTurn1CustomRules(prompt, " \n", true), prompt);

  const base = { platform: "win32", role: "oracle", engine: "codex", cwd: "Z:\\repo" };
  const cmdFailure = { activities: [{ kind: "cmd", exitCode: -1 }] };
  const hint = formatMappedDriveSandboxHint({ ...base, ...cmdFailure });
  assert.match(hint,/^\[Hint\].*error 267.*local checkout\.$/);
  assert.equal(formatMappedDriveSandboxHint({ ...base, errorText: "CreateProcessWithLogonW failed: 267" }), hint);
  assert.equal(formatMappedDriveSandboxHint({ ...base, resultText: "ERROR_DIRECTORY" }), hint);
  assert.equal(formatMappedDriveSandboxHint({ ...base, ...cmdFailure, cwd: "c:\\repo" }), "");
  assert.equal(formatMappedDriveSandboxHint({ ...base, ...cmdFailure, engine: "dsh" }), "");
  assert.equal(formatMappedDriveSandboxHint({ ...base, ...cmdFailure, role: "hephaestus" }), hint);
  assert.equal(formatMappedDriveSandboxHint({ ...base, ...cmdFailure, platform: "linux" }), "");
  assert.equal(formatMappedDriveSandboxHint({ ...base, activities: [{ kind: "cmd", exitCode: 0 }] }), "");
  assert.equal(formatMappedDriveSandboxHint({ ...base, activities: [{ kind: "edit", exitCode: -1 }] }), "");
  console.log("Role custom rules defaults, persistence, clamping, Turn 1 injection, and mapped-drive hint PASSED.");
}
