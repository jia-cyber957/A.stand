/**
 * Scenario: the X-Ray tool-input summariser.
 *
 * The summariser output feeds the dashboard activity list, so it must stay
 * single-line, bounded to 110 characters and shape-correct per tool family.
 */
import assert from "node:assert/strict";
import { summarizeToolInput } from "../../../src/engines/acp.mjs";

export function runSummarizeToolInput() {
  const cases = [
    // Shell tools -> `${title}: ${command}`
    [summarizeToolInput("pwsh", { command: "npm run test:e2e" }), /^pwsh: npm run test:e2e$/],
    [summarizeToolInput("bash", { cmd: "ls -la" }), /^bash: ls -la$/],
    [summarizeToolInput("run_command", { script: "go test ./..." }), /^run_command: go test \.\/\.\.\.$/],
    // File tools -> `${title} ${shortPath} L{start}-{end}`
    [
      summarizeToolInput("read", {
        path: ["C:", "Users", "fixture", "Desktop", "proj", "src", "core", "store.mjs"].join("\\"),
        start_line: 10,
        end_line: 20,
      }),
      /^read …\/core\/store\.mjs L10-20$/,
    ],
    [summarizeToolInput("edit", { file_path: ["", "home", "fixture", "app", "src", "ui", "app.js"].join("/") }), /^edit …\/ui\/app\.js$/],
    [summarizeToolInput("write", { target_file: "README.md" }), /^write README\.md$/],
    // Search tools -> `${title} "${pattern}" in ${shortPath}`
    [summarizeToolInput("grep", { pattern: "fooBar", path: "src/core/store.mjs" }), /^grep "fooBar" in …\/core\/store\.mjs$/],
    [summarizeToolInput("glob", { pattern: "**/*.mjs" }), /^glob "\*\*\/\*\.mjs"$/],
    // Generic fallbacks
    [summarizeToolInput("mystery", { alpha: "hello world" }), /^mystery hello world$/],
    [summarizeToolInput("mystery", { n: 1, flag: true }), /^mystery \{"n":1,"flag":true\}$/],
    [summarizeToolInput("tool", null), /^tool$/],
  ];
  for (const [actual, expected] of cases) {
    assert.match(actual, expected, `summarizeToolInput mismatch: got "${actual}"`);
    assert.ok(actual.length <= 110, `summarizeToolInput must stay <=110 chars, got ${actual.length}: ${actual}`);
    assert.ok(!/[\r\n]/.test(actual), "summarizeToolInput must stay single-line");
  }
  const long = summarizeToolInput("pwsh", { command: `echo ${"x".repeat(400)}` });
  assert.ok(long.length <= 110, `Long command must be capped, got ${long.length}`);
  assert.ok(long.endsWith("…"), "Long command should be ellipsized");
  console.log("summarizeToolInput (shell / file+range / search / generic) PASSED.");
}
