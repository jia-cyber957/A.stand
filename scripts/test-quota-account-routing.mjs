import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAccountRotationProxy } from "../src/core/orchestrator/cli-account-rotation.mjs";
import { classifyChannelFailure } from "../src/core/model-cooldown.mjs";
import { officialQuotaTargets } from "../src/core/quotas/registry.mjs";
import { QuotaScheduler } from "../src/core/quotas/scheduler.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { detectDoubaoQuotaNotice, doubaoQuotaNoticeError } from "../src/engines/doubao/limit-notice.mjs";
import { UniversalAcpEngine } from "../src/engines/universal-acp.mjs";

const HERE = fileURLToPath(import.meta.url);
const TIMEOUT = { timeout: 20_000 };
/** The upstream notice carries a placeholder subscription URL plus fixture log/user ids. */
const NOTICE = "抱歉，近 7 天免费额度已用完。如需继续使用，请开通豆包订阅：https://example.invalid/subscribe?token=placeholder-token (log_id: fixture-log, user_id: fixture-user)";
const QUOTED_NOTICE = "您的额度已用完，请开通订阅后重试。";

function tempDir(t, prefix = "astand-quota-routing-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A minimal Doubao login tree: one uid directory with a sign-in cookie. */
function writeDoubaoLogin(root, uid) {
  const dir = path.join(root, uid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "db_storage.json"),
    JSON.stringify({ user: { sessionid: `session-${uid}`, uid_tt: uid } }));
  return dir;
}

/** The fake ACP child: it answers every prompt with the provider's quota notice. */
function mockAgent({ withToolCall = false } = {}) {
  const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const io = readline.createInterface({ input: process.stdin });
  io.on("line", (line) => {
    let payload;
    try { payload = JSON.parse(line); } catch { return; }
    const { id, method, params } = payload;
    if (method === "session/new") return send({ id, result: { sessionId: `notice-${process.pid}` } });
    if (method === "session/prompt") {
      if (withToolCall) {
        send({
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: "call-1", title: "lookup", kind: "read", rawInput: {} },
          },
        });
      }
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: NOTICE } },
        },
      });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    return send({ id, result: {} });
  });
}

if (process.argv[2] === "--fake-acp") {
  mockAgent();
} else if (process.argv[2] === "--fake-acp-tool") {
  mockAgent({ withToolCall: true });
} else {
  test("a channel-backed CLI model resolves its own quota target instead of the channel id", TIMEOUT, async () => {
    const refreshed = [];
    const targets = [
      { provider: "deepseek", source: "official_api", profileId: "default", region: "default",
        accountScope: "scope-default", accountVerified: true },
      // The backup account of the very same channel: its profile id is NOT the channel id.
      { provider: "deepseek", source: "official_api", profileId: "profile-backup1", region: "default",
        channelId: "chan-1", accountScope: "scope-backup1", accountVerified: true },
      { provider: "deepseek", source: "official_api", profileId: "profile-other", region: "default",
        channelId: "chan-2", accountScope: "scope-other", accountVerified: true },
    ];
    const scheduler = new QuotaScheduler({
      store: { getRoleConfig: () => ({ queue: [] }) },
      quotas: {
        get: () => ({ snapshot: null, refreshing: false, savedAt: 0, credentialChanged: false }),
        refresh: async (target) => { refreshed.push(target.profileId); },
        save: () => {},
      },
      plugins: { automaticQuotaTargets: async () => [] },
      env: {},
      targets: (include) => targets.filter(include),
      installed: () => true,
    });

    const channelModel = { id: "cli:deepseek:chan-1", engine: "deepseek-harness", channelId: "chan-1" };
    assert.equal(await scheduler.triggerAccount(channelModel, "profile-backup1", "error"), "deepseek");
    assert.deepEqual(refreshed, ["profile-backup1"], "the backup target of the channel must be refreshed");

    // A different channel's backup must never be picked up for this model.
    refreshed.length = 0;
    await scheduler.triggerAccount({ id: "cli:deepseek:chan-9", engine: "deepseek-harness", channelId: "chan-9" },
      "profile-backup1", "error");
    assert.deepEqual(refreshed, [], "an unrelated channel must not match");

    // A plain CLI model still resolves by its account profile.
    refreshed.length = 0;
    const cliTargets = [
      { provider: "doubao", source: "official_cli", profileId: "default", region: "default",
        accountScope: "scope-main", accountVerified: true },
      { provider: "doubao", source: "official_cli", profileId: "profile-backup1", region: "default",
        accountScope: "scope-backup", accountVerified: true },
    ];
    const cliScheduler = new QuotaScheduler({
      store: { getRoleConfig: () => ({ queue: [] }) },
      quotas: {
        get: () => ({ snapshot: null, refreshing: false, savedAt: 0, credentialChanged: false }),
        refresh: async (target) => { refreshed.push(target.profileId); },
        save: () => {},
      },
      plugins: { automaticQuotaTargets: async () => [] },
      env: {},
      targets: (include) => cliTargets.filter(include),
      installed: () => true,
    });
    await cliScheduler.triggerAccount({ id: "cli:doubao:default", engine: "doubao" }, "profile-backup1", "error");
    assert.deepEqual(refreshed, ["profile-backup1"]);
    scheduler.close();
    cliScheduler.close();
  });

  test("a Doubao quota row follows the active profile instead of the live login tree", TIMEOUT, async (t) => {
    const dataDir = tempDir(t);
    const localAppData = path.join(dataDir, "localappdata");
    const store = new RelayStore(dataDir);
    const added = store.addCliAccountProfile("doubao", "备用");
    assert.equal(added.ok, true);
    const backup = added.profile;

    const vaultRoot = path.join(dataDir, "cli-profiles", "doubao");
    writeDoubaoLogin(path.join(vaultRoot, "default", "doubao-cli-pc-login"), "uid-main");
    writeDoubaoLogin(path.join(vaultRoot, backup.id, "doubao-cli-pc-login"), "uid-backup");
    const liveRoot = path.join(localAppData, "doubao_cli", "doubao-cli-pc-login");
    writeDoubaoLogin(liveRoot, "uid-live");
    // The user switched the active account to the backup: the live tree now holds the backup.
    fs.writeFileSync(path.join(vaultRoot, "active.json"),
      JSON.stringify({ activeProfileId: backup.id, updatedAt: new Date().toISOString() }));

    const rows = await officialQuotaTargets(store, { LOCALAPPDATA: localAppData }, dataDir,
      (row) => row.provider === "doubao");
    const main = rows.find((row) => row.profileId === "default");
    const backupRow = rows.find((row) => row.profileId === backup.id);
    assert.ok(main && backupRow, "both Doubao accounts must produce a quota row");

    // #1 is not active any more: it must read its own vault, never the backup's live quota.
    assert.equal(main.root, path.join(vaultRoot, "default", "doubao-cli-pc-login"));
    assert.equal(main.doubaoUid, "uid-main");
    assert.equal(main.accountVerified, true);
    // The active account still reads the live login tree.
    assert.equal(backupRow.root, liveRoot);
    assert.equal(backupRow.doubaoUid, "uid-live");
    // The label contract is untouched.
    assert.equal(main.accountLabel, "主");
    assert.equal(backupRow.accountLabel, "备1");
  });

  test("the Doubao quota notice is recognized without flagging restated or tool-backed answers", TIMEOUT, () => {
    for (const notice of [
      NOTICE,
      "近 7 天免费额度已用完",
      "抱歉，您的免费额度已用完，如需继续使用，请开通豆包订阅后重试。",
      "Your free quota has been used up. Please subscribe to Doubao to continue.",
      "免费额度已用完。恢复时间：2026-12-11 09:00。",
    ]) {
      assert.equal(detectDoubaoQuotaNotice(notice), true, `must detect: ${notice}`);
    }
    for (const answer of [
      "这里用一个计数器记录重试次数，quota 变量保存剩余额度。",
      "因为您的额度已用完，请开通豆包订阅后重试。",
      "额度用完后需要重新购买套餐才能继续使用。",
      "The retry loop stops when the quota is exhausted and the client waits for the next window.",
      "下面是本周的用量统计表格，第一列是模型名称，第二列是调用次数。",
      "```js\nif (quota.used >= quota.limit) console.log('quota exhausted');\n```",
      // Restating/translating a pasted notice: an earlier sentence puts it out of first place.
      `好的。${QUOTED_NOTICE}`,
      `以下这段是豆包返回的额度提示。${QUOTED_NOTICE}`,
      // ...or the answer wraps it with quoting markers.
      `翻译如下：${QUOTED_NOTICE}`,
      `这是原文：${QUOTED_NOTICE}`,
      `${QUOTED_NOTICE}以上是翻译结果。`,
      // ...or adds ordinary prose after it.
      `${QUOTED_NOTICE}这是一段对提示的普通解释。`,
      // A verbose answer is not a provider notice.
      `${QUOTED_NOTICE}${"补充说明".repeat(60)}`,
    ]) {
      assert.equal(detectDoubaoQuotaNotice(answer), false, `must not flag: ${answer}`);
    }
    // A tool call proves the model was working on the request: its quota wording is an answer.
    assert.equal(detectDoubaoQuotaNotice(NOTICE, { hasToolActions: true }), false);
    assert.equal(detectDoubaoQuotaNotice(QUOTED_NOTICE, { hasToolActions: true }), false);
  });

  test("a Doubao answer with a tool call may quote the notice without failing the turn", TIMEOUT, async (t) => {
    const dir = tempDir(t);
    const engine = new UniversalAcpEngine({ id: "doubao", readOnlyMode: "plan", writeMode: "bypass_permissions", args: [HERE, "--fake-acp-tool"] },
      () => ({ command: process.execPath }));
    try {
      const result = await engine.runTurn({
        cwd: dir, role: "oracle", model: { id: "cli:doubao:default", modelName: "", engine: "doubao" },
        prompt: "把这条额度提示翻译成英文", idleTimeoutMs: 8_000, absoluteTimeoutMs: 10_000,
      });
      assert.equal(result.interrupted, false);
      assert.equal(result.text, NOTICE);
      assert.ok(!result.isQuotaDepleted, "a tool-backed answer must not be a quota failure");
    } finally {
      await engine.shutdown();
    }
  });

  test("a Doubao quota notice fails the turn and never leaks the upstream text", TIMEOUT, async (t) => {
    const dir = tempDir(t);
    const engine = new UniversalAcpEngine({ id: "doubao", readOnlyMode: "plan", writeMode: "bypass_permissions", args: [HERE, "--fake-acp"] },
      () => ({ command: process.execPath }));
    try {
      await assert.rejects(
        () => engine.runTurn({
          cwd: dir, role: "oracle", model: { id: "cli:doubao:default", modelName: "", engine: "doubao" },
          prompt: "hello", idleTimeoutMs: 8_000, absoluteTimeoutMs: 10_000,
        }),
        (err) => {
          assert.equal(err.isQuotaDepleted, true);
          assert.equal(classifyChannelFailure(err), "quota");
          assert.match(err.message, /QUOTA_NOTICE/);
          assert.ok(!/https?:\/\//.test(err.message), "no subscription URL may reach the error");
          assert.ok(!/log_id|user_id|secret-token/.test(err.message), "no log id or user id may reach the error");
          return true;
        },
      );
    } finally {
      await engine.shutdown();
    }
  });

  test("a Doubao quota notice cools the account down and falls back to the next account", TIMEOUT, async (t) => {
    const dataDir = tempDir(t);
    const store = new RelayStore(dataDir);
    const added = store.addCliAccountProfile("doubao", "备用");
    assert.equal(added.ok, true);
    const backup = added.profile;
    const vaultRoot = path.join(dataDir, "cli-profiles", "doubao");
    const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA };
    const local = path.join(dataDir, "local");
    Object.assign(process.env, { HOME: dataDir, USERPROFILE: dataDir, LOCALAPPDATA: local });
    t.after(() => { for (const [k, v] of Object.entries(previousHome)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
    writeDoubaoLogin(path.join(vaultRoot, backup.id, "doubao-cli-pc-login"), "uid-backup");
    const liveBase = process.platform === "win32" ? path.join(local, "doubao_cli") : path.join(dataDir, ".doubao");
    writeDoubaoLogin(path.join(liveBase, "doubao-cli-pc-login"), "uid-main");
    fs.writeFileSync(path.join(vaultRoot, "active.json"),
      JSON.stringify({ activeProfileId: "default", updatedAt: new Date().toISOString() }));

    const attempts = [];
    const switched = [];
    const base = {
      id: "doubao",
      supportsLaunchOverlay: false,
      runTurn: async () => { throw doubaoQuotaNoticeError("doubao"); },
    };
    const proxy = createAccountRotationProxy(base, { engineId: "doubao", store });
    const modelId = "cli:doubao:default";
    await assert.rejects(
      () => proxy.runTurn({
        model: { id: modelId, mode: "cli", engine: "doubao" },
        prompt: "hello",
        switchAccount: async (target) => {
          assert.equal(target, backup.id);
          const live = path.join(liveBase, "doubao-cli-pc-login");
          const retired = path.join(liveBase, "previous-fixture-login");
          for (const candidate of [live, retired]) {
            assert.ok(path.resolve(candidate).startsWith(path.resolve(dataDir) + path.sep));
          }
          fs.renameSync(live, retired);
          fs.cpSync(path.join(vaultRoot, target, "doubao-cli-pc-login"), live, { recursive: true });
          fs.writeFileSync(path.join(vaultRoot, "active.json"), JSON.stringify({ activeProfileId: target }));
          switched.push(target);
        },
        onProfileSelected: (profileId) => { attempts.push(profileId); },
        onAccountFailure: () => {},
      }),
      (err) => {
        assert.equal(err.isQuotaDepleted, true);
        assert.equal(err.accountCooldownHandled, true);
        return true;
      },
    );
    assert.deepEqual(attempts, ["default", backup.id], "the second account must be tried");
    assert.deepEqual(switched, [backup.id], "the fallback account must be activated");
    const cooldown = store.getActiveCooldown(modelId, { accountScope: "doubao::default" });
    assert.ok(cooldown, "the exhausted account must be cooled down");
    assert.equal(cooldown.reason, "quota_depleted");
    assert.equal(cooldown.manualOnly, false);
  });
}
