import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createReviewMethods } from "../src/core/orchestrator/review.mjs";

const TIMEOUT = { timeout: 15_000 };

function createHarness(model) {
  const workDir = path.join(os.tmpdir(), "review-target-forwarding-workdir");
  const channel = {
    id: "fixture-channel",
    enabled: true,
    baseUrl: "https://api.example.test/v1",
    models: [{ id: model.sourceModelId || model.id, modelName: model.modelName }],
  };
  const store = {
    dataDir: workDir,
    settings: { channels: [channel], cliModelWhitelist: null },
    getRoleConfig: () => ({ role: "oracle", effort: "medium", queue: [model.id] }),
    getSessionById: () => null,
    getActiveCooldown: () => null,
    getCliAccountProfiles: () => [{ id: "default", enabled: true }],
  };
  const ctx = {
    store,
    engines: {},
    modelCooldowns: { sweep() {} },
    async ask(args) {
      askCalls.push(args);
      return { status: "completed", prompt: args.prompt };
    },
  };
  const askCalls = [];
  const ops = () => ({
    selectModels: () => ({ models: [model], mode: "explicit", notes: [] }),
  });
  const { private: methods } = createReviewMethods(ops);

  return {
    askCalls,
    async review(args) {
      let delegated = false;
      const result = await methods.launchReview.call(
        ctx,
        { cwd: workDir, ...args },
        {
          waitSec: 1,
          deadline: Date.now() + 5_000,
          clientAttribution: null,
          idempotency: {},
          release: ({ delegated: isDelegated } = {}) => { delegated = Boolean(isDelegated); },
        },
      );
      assert.equal(delegated, true, "expected review to delegate through this.ask");
      assert.equal(result.status, "completed", result.text);
      return askCalls.at(-1);
    },
  };
}

const CLAUDE_MODEL = {
  id: "cli:claude-code:fixture-review",
  queueKey: "cli:claude-code:fixture-review",
  engine: "claude-code",
  modelName: "fixture-review",
  name: "Fixture Review",
};

const MOUNTED_CODEX_MODEL = {
  id: "via:codex:fixture-mounted-review",
  queueKey: "via:codex:fixture-mounted-review",
  sourceModelId: "fixture-mounted-source",
  engine: "codex",
  mode: "api",
  mounted: true,
  channelId: "fixture-channel",
  modelName: "fixture-mounted-source",
  name: "Mounted Fixture Review",
};

test("non-Codex review forwards distinct commit shas alongside instructions", TIMEOUT, async () => {
  const instructions = "Focus on concurrency regressions.";
  const harness = createHarness(CLAUDE_MODEL);

  await harness.review({ targetType: "commit", sha: "aaaa1111", instructions });
  await harness.review({ targetType: "commit", sha: "bbbb2222", instructions });

  assert.equal(harness.askCalls.length, 2);
  const [first, second] = harness.askCalls.map((call) => call.prompt);
  assert.ok(first.includes("aaaa1111"), first);
  assert.ok(!first.includes("bbbb2222"), first);
  assert.ok(second.includes("bbbb2222"), second);
  assert.ok(!second.includes("aaaa1111"), second);
  assert.notEqual(first, second);
  assert.ok(first.includes(instructions), first);
  assert.ok(second.includes(instructions), second);
});

test("non-Codex review forwards distinct base branches alongside instructions", TIMEOUT, async () => {
  const instructions = "Check migration safety.";
  const harness = createHarness(CLAUDE_MODEL);

  await harness.review({ targetType: "baseBranch", branch: "main", instructions });
  await harness.review({ targetType: "baseBranch", branch: "release/2.0", instructions });

  assert.equal(harness.askCalls.length, 2);
  const [first, second] = harness.askCalls.map((call) => call.prompt);
  assert.ok(first.includes("main"), first);
  assert.ok(!first.includes("release/2.0"), first);
  assert.ok(second.includes("release/2.0"), second);
  assert.notEqual(first, second);
  assert.ok(first.includes(instructions), first);
  assert.ok(second.includes(instructions), second);
});

test("non-Codex review default prompts include sha or branch when instructions are omitted", TIMEOUT, async () => {
  const harness = createHarness(CLAUDE_MODEL);

  const commitCall = await harness.review({
    targetType: "commit",
    sha: "  cccc3333  ",
    instructions: "   ",
  });
  const branchCall = await harness.review({ targetType: "baseBranch", branch: "  feature/review-target  " });

  assert.ok(commitCall.prompt.includes("cccc3333"), commitCall.prompt);
  assert.ok(branchCall.prompt.includes("feature/review-target"), branchCall.prompt);
  assert.ok(!commitCall.prompt.includes("Review target:"), commitCall.prompt);

  const customCall = await harness.review({ targetType: "custom", instructions: "Custom review scope" });
  assert.equal(customCall.prompt, "Custom review scope");
  const uncommittedCall = await harness.review({ targetType: "uncommittedChanges" });
  assert.ok(uncommittedCall.prompt.includes("uncommittedChanges"), uncommittedCall.prompt);
});

test("mounted Codex review delegation preserves target sha and branch", TIMEOUT, async () => {
  const instructions = "Verify mounted delegation.";
  const harness = createHarness(MOUNTED_CODEX_MODEL);

  const commitCall = await harness.review({
    targetType: "commit",
    sha: "dddd4444",
    instructions,
  });
  const branchCall = await harness.review({
    targetType: "baseBranch",
    branch: "release/mounted",
    instructions,
  });

  assert.ok(commitCall.prompt.includes("dddd4444"), commitCall.prompt);
  assert.ok(commitCall.prompt.includes(instructions), commitCall.prompt);
  assert.ok(branchCall.prompt.includes("release/mounted"), branchCall.prompt);
  assert.ok(branchCall.prompt.includes(instructions), branchCall.prompt);
});
