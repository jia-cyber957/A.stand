/**
 * Scenario: local handoff brief + channel failure classification.
 *
 * Covers the "relay" half of the CLI platform: the brief an interrupted job
 * hands over to the next agent, and the failures that are allowed to rotate
 * to another account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildLocalHandoffBrief, classifyChannelFailure } from "../../../src/core/orchestrator.mjs";
import { git } from "../../fixtures/git.mjs";
import { withTempDir } from "../../fixtures/temp-dirs.mjs";

export async function runHandoffScenarios({ test }) {
  await test("buildLocalHandoffBrief emits all 5 sections, 15 deduped steps, git state, tail", async () => {
    await withTempDir("astand-handoff-", async (dir) => {
      git(dir, "init", "--quiet");
      git(dir, "config", "core.hooksPath", path.join(dir, "no-hooks"));
      fs.writeFileSync(path.join(dir, "changed.txt"), "fixture\n", "utf8");
      const activities = [];
      for (let i = 0; i < 20; i++) {
        activities.push({ kind: "cmd", type: "cmd_done", status: "done", summary: `completed step ${i}` });
      }
      activities.push({ kind: "cmd", type: "cmd_done", status: "done", summary: "completed step 0" });
      const output = `START_MARKER${"x".repeat(5_000)}END_MARKER`;
      const brief = buildLocalHandoffBrief({
        originalPrompt: "Implement the multi-CLI backend safely.",
        fromLabel: "Qoder Work",
        reason: "5xx/连接中断",
        activities,
        cwd: dir,
        lastOutput: output,
      });
      const headers = [
        "## 1. 原始任务目标",
        "## 2. 已完成操作",
        "## 3. 当前现场（git status --short）",
        "## 4. 中断前最后输出",
        "## 5. 接力要求",
      ];
      let cursor = -1;
      for (const header of headers) {
        const at = brief.indexOf(header);
        assert.ok(at > cursor, `missing or out-of-order section: ${header}`);
        cursor = at;
      }
      assert.match(brief, /Implement the multi-CLI backend safely/);
      assert.match(brief, /changed\.txt/);
      assert.match(brief, /END_MARKER/);
      assert.doesNotMatch(brief, /START_MARKER/);
      assert.match(brief, /Qoder Work/);
      assert.match(brief, /不要推倒重做/);
      const stepSection = brief.split("## 2. 已完成操作\n")[1].split("\n\n## 3.")[0];
      assert.equal((stepSection.match(/^- /gm) || []).length, 15, "must cap meaningful steps at 15");
      assert.equal(stepSection.match(/completed step 0$/gm)?.length, 1, "must deduplicate steps");
    });
  });

  await test("buildLocalHandoffBrief degrades safely outside a git repository", async () => {
    await withTempDir("astand-handoff-plain-", async (dir) => {
      const brief = buildLocalHandoffBrief({
        originalPrompt: "plain task",
        fromLabel: "Codex",
        reason: "401 登录失效",
        activities: [{ kind: "read", type: "read", status: "done", summary: "read source file" }],
        cwd: dir,
        lastOutput: "",
      });
      assert.match(brief, /不是 Git 仓库/);
      assert.match(brief, /read source file/);
      assert.match(brief, /\(无输出\)/);
    });
  });

  await test("channel failures rotate only for 429/quota, 5xx/disconnect, 401", () => {
    assert.equal(classifyChannelFailure({ message: "HTTP 429 too many requests" }), "rate_limit");
    assert.equal(classifyChannelFailure({ message: "balance exhausted", isQuotaDepleted: true }), "quota");
    assert.equal(classifyChannelFailure({ message: "HTTP 503 Service Unavailable" }), "server");
    assert.equal(classifyChannelFailure({ message: "socket hang up" }), "server");
    assert.equal(classifyChannelFailure({ message: "HTTP 401 unauthorized" }), "auth");
    assert.equal(classifyChannelFailure({ message: "HTTP 400 invalid request" }), null);
    assert.equal(classifyChannelFailure({ message: "turn timed out after 500ms" }), null);
    assert.equal(classifyChannelFailure({ message: "silent for 300s", isPromptTimeout: true }), null);
    assert.equal(classifyChannelFailure({ message: "interrupted by user" }), null);
  });
}
