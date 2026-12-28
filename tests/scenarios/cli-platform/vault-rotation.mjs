/**
 * Scenario: Doubao account vault switching and multi-account rotation.
 *
 * Switching the Doubao vault must refuse while a job is running, and the
 * per-account cooldown scopes must stay independent across profiles.
 */
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  describeDoubaoLockError,
  isDoubaoLockError,
  swapDoubaoAccountVault,
  withDoubaoVaultLock,
} from "../../../src/core/cli-profiles.mjs";
import {
  accountScopeKey,
  createAccountRotationProxy,
  enabledProfileIds,
} from "../../../src/core/orchestrator/cli-account-rotation.mjs";
import { withTempDir } from "../../fixtures/temp-dirs.mjs";

export async function runVaultRotationScenarios({ test }) {
  await test("doubao vault refuses to switch while a job runs and reports EPERM in plain Chinese", async () => {
    await withTempDir("astand-doubao-vault-", async (dataDir) => {
      // ① A running Doubao job must block the swap before the live login directory is touched.
      let closeCalls = 0;
      const blocked = await swapDoubaoAccountVault({
        dataDir,
        targetProfileId: "profile-a",
        guards: {
          hasRunningJobs: () => ["job-1", "job-2"],
          closeIdleAcpChildren: async () => {
            closeCalls += 1;
            return { ok: true };
          },
        },
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.blocked, true);
      assert.match(blocked.error, /当前有豆包任务正在运行/);
      assert.match(blocked.error, /job-1、job-2/);
      assert.match(blocked.error, /拒绝切换/);
      assert.equal(closeCalls, 0, "must not touch child processes when a job is still running");

      // ② Idle children that A.stand could not release also block, with a Chinese explanation.
      const busy = await swapDoubaoAccountVault({
        dataDir,
        targetProfileId: "profile-a",
        guards: {
          hasRunningJobs: () => [],
          closeIdleAcpChildren: async () => ({ ok: false, busy: 2 }),
        },
      });
      assert.equal(busy.ok, false);
      assert.equal(busy.blocked, true);
      assert.match(busy.error, /仍持有正在执行任务的豆包子进程（2 个）/);

      // ③ An invalid profile id is rejected before any filesystem work.
      const invalid = await swapDoubaoAccountVault({ dataDir, targetProfileId: "../escape" });
      assert.equal(invalid.ok, false);
      assert.match(invalid.error, /Invalid CLI profile id/);
    });

    // ④ Raw Windows lock errors are translated, never dumped as an English stack.
    for (const code of ["EPERM", "EBUSY", "EACCES"]) {
      assert.equal(isDoubaoLockError({ code }), true, `${code} must be recognised as a lock error`);
      const message = describeDoubaoLockError({ code, message: `${code}: operation not permitted, open 'C:\\x'` });
      assert.match(message, /豆包登录目录正被其他程序占用/);
      assert.match(message, new RegExp(code));
      assert.match(message, /请先关闭正在运行的豆包 CLI/);
      assert.match(message, /结束所有 doubao\.exe 进程/);
      assert.doesNotMatch(message, /at Object\.|node:internal/, "must not leak a raw stack");
    }
    assert.equal(isDoubaoLockError({ code: "ENOENT" }), false);
    assert.match(describeDoubaoLockError({ code: "EPERM" }, "保存当前豆包账号快照"), /^保存当前豆包账号快照失败/);

    // ⑤ The vault lock serializes concurrent callers instead of letting them race on the directory.
    const order = [];
    const first = withDoubaoVaultLock(async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 20));
      order.push("a-end");
    });
    const second = withDoubaoVaultLock(async () => {
      order.push("b-start");
      order.push("b-end");
    });
    await Promise.all([first, second]);
    assert.deepEqual(order, ["a-start", "a-end", "b-start", "b-end"]);

    // A rejected task must not poison the queue for the next caller.
    await withDoubaoVaultLock(async () => {
      throw new Error("boom");
    }).catch(() => {});
    assert.equal(await withDoubaoVaultLock(async () => "still-alive"), "still-alive");
  });

  await test("multi-account rotation keeps ${engineId}::${profileId} cooldowns independent", async () => {
    await withTempDir("astand-rotation-", async (dataDir) => {
      const cooldowns = new Map();
      const store = {
        dataDir,
        getCliAccountProfiles: () => [
          { id: "default", enabled: true, isDefault: true },
          { id: "profile-a", enabled: true },
          { id: "profile-b", enabled: true },
          { id: "profile-off", enabled: false },
        ],
        getActiveCooldown: (modelId, { accountScope } = {}) => {
          const entry = cooldowns.get(modelId);
          return entry && entry.accountScope === accountScope ? entry : null;
        },
        cooldowns: {},
        saveCooldowns(next) { this.cooldowns = next; },
        setCooldown: (modelId, entry) => {
          cooldowns.set(modelId, entry);
          return entry;
        },
      };

      assert.deepEqual(enabledProfileIds(store, "codex"), ["default", "profile-a", "profile-b"]);
      assert.equal(accountScopeKey("codex", "profile-a"), "codex::profile-a");
      assert.equal(accountScopeKey("codex", ""), "codex::default");

      const seen = [];
      const rateLimited = Object.assign(new Error("429 quota exhausted"), { isRateLimit: true });
      const base = {
        id: "codex",
        descriptor: { id: "codex" },
        latestModels: [],
        async runTurn({ model }) {
          const home = process.env.CODEX_HOME || "(native)";
          seen.push(home);
          if (home.includes("profile-a")) throw rateLimited;
          return { text: "ok", resolvedModel: model.modelName, sessionId: "s1" };
        },
      };

      const proxy = createAccountRotationProxy(base, { engineId: "codex", store });
      assert.notEqual(proxy, base, "3 enabled accounts must produce a rotation proxy");

      const originalCodexHome = process.env.CODEX_HOME;
      try {
        const result = await proxy.runTurn({ model: { id: "cli:codex:gpt", modelName: "gpt" }, preferredProfileId: "profile-a" });
        assert.equal(result.text, "ok");
        assert.equal(seen.length, 2, "the explicitly bound profile-a hands off to profile-b");
        assert.ok(seen[0].includes("profile-a"));
        assert.ok(seen[1].includes("profile-b"));
        assert.equal(proxy.currentProfileId(), "profile-b");
        assert.equal(proxy.currentAccountScope(), "codex::profile-b");

        // The rate-limited account is cooled under its own scope only.
        const cooled = cooldowns.get("cli:codex:gpt");
        assert.equal(cooled.accountScope, "codex::profile-a");
        assert.equal(cooled.reason, "quota_depleted");
        assert.equal(store.getActiveCooldown("cli:codex:gpt", { accountScope: "codex::profile-a" }), cooled);
        assert.equal(store.getActiveCooldown("cli:codex:gpt", { accountScope: "codex::profile-b" }), null);

        // A second turn must skip the cooled account entirely.
        seen.length = 0;
        await proxy.runTurn({ model: { id: "cli:codex:gpt", modelName: "gpt" } });
        assert.deepEqual(seen.map((home) => path.basename(home)), ["profile-b"]);
      } finally {
        if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = originalCodexHome;
      }
      assert.equal(process.env.CODEX_HOME, originalCodexHome, "profile overlay must be restored");
    });

    // A single enabled account must keep the exact previous behaviour: no proxy, no env swap.
    const singleStore = {
      dataDir: os.tmpdir(),
      getCliAccountProfiles: () => [{ id: "default", enabled: true, isDefault: true }],
      getActiveCooldown: () => null,
      setCooldown: () => {},
    };
    const plain = { id: "codex", async runTurn() { return { text: "ok" }; } };
    assert.equal(createAccountRotationProxy(plain, { engineId: "codex", store: singleStore }), plain);

    // A non-rotatable failure must propagate untouched instead of burning the other accounts.
    const hardStore = {
      dataDir: os.tmpdir(),
      getCliAccountProfiles: () => [
        { id: "default", enabled: true, isDefault: true },
        { id: "profile-a", enabled: true },
      ],
      getActiveCooldown: () => null,
      setCooldown: () => {
        throw new Error("must not record a cooldown for a non-rotatable failure");
      },
    };
    let attempts = 0;
    const failing = {
      id: "codex",
      async runTurn() {
        attempts += 1;
        throw new Error("context length exceeded");
      },
    };
    const hardProxy = createAccountRotationProxy(failing, { engineId: "codex", store: hardStore });
    await assert.rejects(() => hardProxy.runTurn({ model: { id: "m" } }), /context length exceeded/);
    assert.equal(attempts, 1, "a non rate-limit failure must not rotate");
  });
}
