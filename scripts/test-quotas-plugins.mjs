import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseRateLimitSnapshot } from "../src/engines/codex/quota.mjs";
import { parseCodexQuota, peekCodexQuota } from "../src/core/quotas/providers/codex.mjs";
import { parseAgyUsage, readAgyQuota, supportsAgyUsage } from "../src/core/quotas/providers/agy.mjs";
import { parseAmpUsage } from "../src/core/quotas/providers/amp.mjs";
import { parseCopilotUsage } from "../src/core/quotas/providers/copilot.mjs";
import { parseDeepSeekApiKey, parseDeepSeekBalance, readDeepSeekQuota } from "../src/core/quotas/providers/deepseek.mjs";
import { readGrokQuota } from "../src/core/quotas/providers/grok.mjs";
import { parseKimiUsage, parseMiMoUsage, readKimiMiMoQuota } from "../src/core/quotas/providers/kimi-mimo.mjs";
import { parseKiroUsage, readKiroCredentials, readKiroQuota } from "../src/core/quotas/providers/kiro.mjs";
import { parseMiniMaxUsage, readMiniMaxQuota } from "../src/core/quotas/providers/minimax.mjs";
import { parseVolcArkUsage } from "../src/core/quotas/providers/volc-ark.mjs";
import { officialQuotaTargets, parseQuotaJson, QuotaRegistry, runQuotaCommand } from "../src/core/quotas/registry.mjs";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { fixtureSecret, manifest, RESET, temp, TIMEOUT, waitFor } from "./quota-test-helpers.mjs";
import { createPluginHttp, parseWorkBuddyCredential } from "../src/core/plugins/http-toolbox.mjs";
import { validateManifest } from "../src/core/plugins/manifest.mjs";
import { createPluginOperations } from "../src/core/plugins/runner.mjs";
import "./test-plugins-fixtures.mjs";
import "./test-quotas-background.mjs";
const normalized = (data, provider = "fixture") => quotaSnapshot({ provider, source: "official_cli" }, data);
test("quota schema derives percentages and preserves balance-only readings", TIMEOUT, () => {
  const snapshot = normalized({ windows: [
    { label: "Calls", used: "5", limit: 20, resetsAt: 1_798_761_600_000 },
    { label: "Balance", remaining: 0, unit: "USD" },
    { label: "Undefined" },
  ] });
  assert.equal(snapshot.usageKnown, true);
  assert.equal(snapshot.windows.length, 2);
  assert.equal(snapshot.windows[0].remainingPercent, 75);
  assert.equal(snapshot.windows[1].remainingPercent, null);
  assert.equal(snapshot.windows[1].remaining, 0);
  assert.equal(normalized({ status: "ok" }).status, "unknown");
});

test("Codex reuses normalized RPC windows", TIMEOUT, () => {
  const rpc = parseRateLimitSnapshot({ planType: "plus", primary: {
    usedPercent: 20, windowDurationMins: 300, resetsAt: 1_798_761_600,
  } });
  const snapshot = normalized(parseCodexQuota(rpc));
  assert.equal(snapshot.plan, "plus");
  assert.equal(snapshot.windows[0].usedPercent, 20);
  assert.equal(snapshot.windows[0].resetsAt, new Date(1_798_761_600_000).toISOString());
});

test("Antigravity checks the version before its zero-token command", TIMEOUT, async () => {
  const output = {
    usage: { total_tokens: 0 }, command: { data: { groups: [{ name: "Gemini",
      buckets: [{ remaining_fraction: 0, reset_time: RESET }, { remaining_fraction: 0.5 }] }] } },
  };
  const calls = [];
  const run = (version) => async (command, args) => {
    calls.push([command, ...args]);
    return args[0] === "--version" ? version : JSON.stringify(output);
  };
  assert.equal(supportsAgyUsage("agy 1.5.0-rc.1"), false);
  assert.equal(supportsAgyUsage("agy 1.5.1"), true);
  assert.equal((await readAgyQuota({ run: run("agy 1.4.99"), parseJson: parseQuotaJson })).error, "unsupported_version");
  assert.deepEqual(calls, [["agy", "--version"]]);
  assert.equal(normalized(await readAgyQuota({ run: run("agy 1.5.0"), parseJson: parseQuotaJson })).windows[0].remainingPercent, 0);
  assert.deepEqual(calls[2], ["agy", "-p", "/usage", "--output-format", "json"]);
  output.command.data.groups = [
    { label: "Gemini", buckets: [{ label: "Weekly Limit Remaining", remaining_fraction: 0.8 }] },
    { name: "Claude", buckets: [{ label: "Claude Weekly Limit Remaining", remaining_fraction: 0.7 }] },
  ];
  assert.deepEqual(parseAgyUsage(output).windows.map(({ label }) => label),
    ["Gemini · Weekly Limit Remaining", "Claude Weekly Limit Remaining"]);
  assert.equal(parseAgyUsage({ ...output, usage: { total_tokens: 1 } }).status, "unknown");
});

test("Grok uses usage --json and preserves the provider status", TIMEOUT, async () => {
  const result = await readGrokQuota({ run: async (name, args) => {
    assert.equal(name, "grok");
    assert.deepEqual(args, ["usage", "--json"]);
    return JSON.stringify({ status: "ok", plan: "SuperGrok", usedPercent: 22, resetsAt: RESET });
  }, parseJson: parseQuotaJson });
  assert.equal(normalized(result).windows[0].remainingPercent, 78);
  const loggedOut = await readGrokQuota({ run: async () => '{"status":"not_logged_in"}', parseJson: parseQuotaJson });
  assert.equal(loggedOut.status, "unauthenticated");
});

test("MiniMax, Amp, Ark and Copilot parse metered and non-metered reads", TIMEOUT, () => {
  const mmx = normalized(parseMiniMaxUsage({ model_remains: [{ model_name: "m", current_interval_remaining_percent: 85,
    current_weekly_remaining_percent: 4, end_time: RESET, weekly_end_time: RESET }] }));
  assert.deepEqual(mmx.windows.map((window) => window.remainingPercent), [85, 4]);
  assert.equal(normalized(parseAmpUsage("Individual credits: $2.50 remaining")).windows[0].remaining, 2.5);
  assert.equal(parseVolcArkUsage({ items: [{ subscribed: false }] }).status, "unsubscribed");
  const ark = normalized(parseVolcArkUsage({ items: [{ subscribed: true, remaining_percent: 33, updated_at: RESET }] }));
  assert.equal(ark.windows[0].remainingPercent, 33);
  assert.equal(ark.observedAt, new Date(RESET).toISOString());
  const copilot = normalized(parseCopilotUsage({ copilot_plan: "individual", quota_reset_date: RESET,
    quota_snapshots: { premium_interactions: { remaining: 100, entitlement: 300 }, chat: { unlimited: true } } }));
  assert.equal(copilot.windows.length, 1);
  assert.equal(copilot.windows[0].used, 200);
  const legacy = normalized(parseCopilotUsage({ access_type_sku: "free_limited_copilot",
    limited_user_quotas: { chat: 4 }, monthly_quotas: { chat: 50 } }));
  assert.equal(legacy.windows[0].used, 46);
  assert.deepEqual(parseAmpUsage("Signed in as fixture@example.com\n**Individual credits:** $2.50 remaining (auto reload)"),
    { account: "fixture@example.com", windows: [{ label: "Individual credits", remaining: 2.5, unit: "USD" }] });
  const unsubscribed = normalized(parseCopilotUsage({ access_type_sku: "no_access", chat_enabled: false,
    copilot_plan: "individual", login: "fixture" }));
  assert.deepEqual([unsubscribed.status, unsubscribed.plan, unsubscribed.account], ["not_subscribed", "individual", "fixture"]);
  assert.deepEqual(parseMiniMaxUsage({ error: { code: 3, message: "No credentials found." } }),
    { status: "unauthenticated", error: "mmx_not_configured" });
});

test("DeepSeek, Kimi and MiMo use scoped bearer reads and handle expired auth", TIMEOUT, async () => {
  assert.equal(parseDeepSeekApiKey("api_key: sk-" + "example"), "sk-" + "example");
  assert.equal(parseDeepSeekApiKey("records:\n  deepseek-account-platform/default:\n    token: oauth-grant"), "");
  assert.equal(parseDeepSeekBalance({ balance_infos: [{ currency: "CNY", total_balance: "10.55" }] }).windows[0].remaining, "10.55");
  const denied = await readDeepSeekQuota({ apiKey: fixtureSecret, fetchJson: async (url, options) => {
    assert.equal(url, "https://api.deepseek.com/user/balance");
    assert.deepEqual(options.headers, { Authorization: `Bearer ${fixtureSecret}` });
    return { response: { status: 401 } };
  } });
  assert.equal(denied.status, "unauthenticated");
  assert.equal(normalized(parseKimiUsage({ usage: { limit: 20, remaining: 2, resetTime: RESET } })).windows[0].used, 18);
  const kimi = await readKimiMiMoQuota({ region: "kimi", credential: { token: fixtureSecret, deviceFile: "device_id" },
    readText: async () => "fixture-device", fetchJson: async (url, options) => {
      assert.equal(url, "https://api.kimi.com/coding/v1/usages");
      assert.equal(options.headers["X-Msh-Platform"], "kimi_code_cli");
      assert.equal(options.headers["X-Msh-Device-Id"], "fixture-device");
      return { response: { status: 404 } };
    } });
  assert.equal(kimi.status, "unsubscribed");
  const mimo = { object: "token_plan", quota: { total_credits: 90, used_credits: 50, remaining_credits: 40 },
    period: { end_at: "2027-01-01 00:00:00" } };
  assert.equal(normalized(parseMiMoUsage(mimo)).windows[0].remaining, 40);
  assert.equal(parseMiMoUsage({ ...mimo, quota: { ...mimo.quota, remaining_credits: 41 } }).status, "unknown");
  const expired = await readKimiMiMoQuota({ region: "mimo", credential: { token: fixtureSecret, expiresAt: 1 },
    fetchJson: () => assert.fail("Expired MiMo credential performed a request") });
  assert.equal(expired.status, "unauthenticated");
});

test("Kiro imports SQLite lazily, opens read-only, reports WAL contention and queries the correct region", TIMEOUT, async (t) => {
  const root = await temp(t);
  const file = path.join(root, "data.sqlite3");
  await fs.writeFile(file, "");
  let closed = false;
  let imported = 0;
  const loadSqlite = async () => {
    imported++;
    return { DatabaseSync: class {
      constructor(name, options) {
        // The live Kiro database is never opened: only a private temp snapshot copy is.
        assert.notEqual(path.resolve(name), path.resolve(file));
        assert.match(path.basename(path.dirname(name)), /^astand-sqlite-/);
        assert.deepEqual(options, { readOnly: true });
      }
      exec(sql) { assert.equal(sql, "PRAGMA busy_timeout=200"); }
      prepare(sql) {
        assert.match(sql, /^SELECT value FROM auth_kv/);
        return { get: (key) => {
          assert.equal(key, "kirocli:odic:token");
          return { value: JSON.stringify({ access_token: fixtureSecret }) };
        } };
      }
      close() { closed = true; }
    } };
  };
  assert.equal(imported, 0);
  const usage = { subscriptionInfo: { subscriptionTitle: "Kiro Pro" }, nextDateReset: RESET,
    usageBreakdownList: [{ resourceType: "CREDIT", currentUsageWithPrecision: 7, currentOveragesWithPrecision: 1, usageLimitWithPrecision: 10 }] };
  const result = await readKiroQuota({ env: {}, kiroDatabase: file, loadSqlite, region: "eu-central-1",
    fetchJson: async (url, { headers }) => {
      assert.equal(closed, true);
      assert.equal(headers.Authorization, `Bearer ${fixtureSecret}`);
      assert.equal(url, "https://q.eu-central-1.amazonaws.com/getUsageLimits?origin=AI_EDITOR&resourceType=AGENTIC_REQUEST");
      return { response: { ok: true }, json: usage };
    } });
  assert.equal(imported, 1);
  assert.equal(normalized(result).windows[0].used, 6);
  assert.equal(parseKiroUsage(usage).plan, "Kiro Pro");
  const unsupported = await readKiroCredentials(file, {
    loadSqlite: async () => { throw Object.assign(new Error("Unavailable"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" }); },
  });
  assert.equal(normalized(unsupported).usageKnown, false);
  assert.equal(unsupported.error, "sqlite_unavailable");
  const locked = await readKiroCredentials(file, { loadSqlite: async () => ({
    DatabaseSync: class { constructor() { throw Object.assign(new Error("database busy"), { errcode: 5 }); } },
  }) });
  assert.equal(locked.error, "sqlite_busy");
});

test("real SQLite reads the Kiro fixture without changing the original database", TIMEOUT, async (t) => {
  const root = await temp(t);
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch (error) {
    assert.ok(["ERR_UNKNOWN_BUILTIN_MODULE", "ERR_MODULE_NOT_FOUND"].includes(error.code));
    return;
  }
  const file = path.join(root, "kiro-fixture.sqlite3");
  const database = new sqlite.DatabaseSync(file);
  try {
    database.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    database.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:odic:token", JSON.stringify({ access_token: fixtureSecret }));
  } finally {
    database.close();
  }
  const before = await fs.readFile(file);
  assert.equal((await readKiroCredentials(file)).accessToken, fixtureSecret);
  assert.deepEqual(await fs.readFile(file), before);
});

test("WAL-mode Kiro snapshots never create or touch files in the real directory", TIMEOUT, async (t) => {
  const home = await temp(t);
  const root = path.join(home, "kiro-cli");
  await fs.mkdir(root);
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch { return; }
  const file = path.join(root, "data.sqlite3");
  const target = async () => (await officialQuotaTargets(null, { LOCALAPPDATA: home }, home,
    ({ provider }) => provider === "kiro"))[0];
  const database = new sqlite.DatabaseSync(file);
  try {
    // A live WAL connection keeps -wal/-shm present, exactly like a running kiro-cli.
    database.exec("PRAGMA journal_mode=WAL");
    database.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const update = (accountId, access_token) => database.prepare("INSERT OR REPLACE INTO auth_kv VALUES (?, ?)")
      .run("kirocli:odic:token", JSON.stringify({ accountId, access_token }));
    update("kiro-first", fixtureSecret);
    const fingerprint = async () => {
      const rows = [];
      for (const name of (await fs.readdir(root)).sort()) {
        const stat = await fs.stat(path.join(root, name));
        rows.push([name, stat.size, stat.mtimeMs]);
      }
      return rows;
    };
    const before = await fingerprint();
    assert.deepEqual(before.map(([name]) => name), ["data.sqlite3", "data.sqlite3-shm", "data.sqlite3-wal"]);
    assert.equal((await readKiroCredentials(file)).accessToken, fixtureSecret);
    const first = await target();
    assert.equal(first.stableAccountIdentity, true);
    assert.deepEqual(await fingerprint(), before, "probing must not create, resize or touch any Kiro file");
    update("kiro-first", "renewed-token");
    const renewed = await target();
    assert.equal(renewed.accountScope, first.accountScope);
    assert.notEqual(renewed.credentialStamp, first.credentialStamp);
    update("kiro-second", "switched-account-token");
    const switched = await target();
    assert.notEqual(switched.accountScope, renewed.accountScope);
    assert.deepEqual((await fingerprint())[0], before[0], "token updates occurred only in WAL");
  } finally {
    database.close();
  }
});

test("official targets rotate scope when credentials change and preserve isolated Kiro regions", TIMEOUT, async (t) => {
  const root = await temp(t);
  const codexHome = path.join(root, ".codex");
  await fs.mkdir(codexHome);
  const authFile = path.join(codexHome, "auth.json");
  await fs.writeFile(authFile, '{ "account_id": "first" }');
  const store = { dataDir: root, settings: { cliAccountProfiles: { kiro: [{ id: "secondary" }] } } };
  const env = { CODEX_HOME: codexHome, AWS_REGION: "eu-central-1" };
  const first = await officialQuotaTargets(store, env, root);
  await fs.writeFile(authFile, '{ "account_id": "updated account" }');
  const second = await officialQuotaTargets(store, env, root);
  assert.notEqual(first.find((item) => item.provider === "codex").accountScope,
    second.find((item) => item.provider === "codex").accountScope);
  const kiro = second.filter((item) => item.provider === "kiro");
  assert.deepEqual(kiro.map(({ profileId, region }) => [profileId, region]),
    [["default", "eu-central-1"], ["secondary", "eu-central-1"]]);
  assert.notEqual(kiro[0].accountScope, kiro[1].accountScope);
  assert.ok(kiro[1].localAppData.startsWith(root));
});

test("same-account renewal preserves the stale quota and forces a probe", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const home = path.join(root, "home");
  const minimax = path.join(home, ".mmx", "config.json");
  await fs.mkdir(path.dirname(minimax), { recursive: true });
  await fs.writeFile(minimax, JSON.stringify({ oauth: { accountId: "same", refreshToken: "first" } }));
  const store = { dataDir: root, settings: { cliAccountProfiles: {} } };
  const env = { HOME: home, LOCALAPPDATA: path.join(home, "AppData", "Local") };
  const target = (rows, provider) => rows.find((row) => row.provider === provider && row.profileId === "default");
  const first = await officialQuotaTargets(store, env, home);
  assert.equal(target(first, "minimax").accountVerified, true);
  // No local credential file (and no env token) means the cache cannot be attributed.
  for (const provider of ["amp", "grok", "agy", "volc-ark"]) {
    assert.equal(target(first, provider).accountVerified, false, provider);
  }
  const ampSecrets = path.join(home, ".local", "share", "amp", "secrets.json");
  await fs.mkdir(path.dirname(ampSecrets), { recursive: true });
  await fs.writeFile(ampSecrets, JSON.stringify({ apiKey: "amp-fixture" }));
  const withAmp = await officialQuotaTargets(store, env, home);
  assert.equal(target(withAmp, "amp").accountVerified, true);
  assert.equal(target(first, "amp").accountScope, target(withAmp, "amp").accountScope);
  assert.notEqual(target(first, "amp").credentialStamp, target(withAmp, "amp").credentialStamp);
  const forces = [];
  let fail = false;
  const registry = new QuotaRegistry({ providers: { minimax: { read: async ({ force }) => {
    forces.push(force);
    if (fail) throw new Error("fixture failure");
    return { windows: [{ label: "Week", usedPercent: forces.length === 1 ? 42 : 19 }] };
  } } }, run: runQuotaCommand, timeoutMs: 500 });
  t.after(() => registry.close());
  assert.equal((await registry.refresh(target(first, "minimax"))).windows[0].usedPercent, 42);
  assert.equal(registry.get(target(first, "minimax")).snapshot.windows[0].usedPercent, 42);
  assert.equal(registry.get(target(first, "minimax")).snapshot.stale, false);
  await fs.writeFile(minimax, JSON.stringify({ oauth: { accountId: "same", refreshToken: "renewed-token" } }));
  const second = await officialQuotaTargets(store, env, home);
  assert.equal(target(first, "minimax").accountScope, target(second, "minimax").accountScope);
  assert.notEqual(target(first, "minimax").credentialStamp, target(second, "minimax").credentialStamp);
  assert.equal(registry.get(target(second, "minimax")).snapshot.stale, true);
  assert.equal(registry.get(target(second, "minimax")).snapshot.windows[0].usedPercent, 42);
  fail = true;
  const retained = await registry.refresh(target(second, "minimax"));
  assert.equal(retained.status, "error");
  assert.equal(retained.stale, true);
  assert.equal(retained.windows[0].usedPercent, 42);
  assert.equal([...registry.cache.values()][0].credentialStamp, target(first, "minimax").credentialStamp);
  fail = false;
  assert.equal((await registry.refresh(target(second, "minimax"), { force: true })).windows[0].usedPercent, 19);
  assert.equal(registry.get(target(second, "minimax")).snapshot.stale, false);
  assert.deepEqual(forces, [false, true, true]);
  await fs.unlink(minimax);
  const signedOut = target(await officialQuotaTargets(store, env, home), "minimax");
  assert.notEqual(signedOut.accountScope, target(second, "minimax").accountScope);
  assert.equal(signedOut.accountVerified, false);
  assert.equal(registry.get(signedOut).snapshot, null);
});

test("Kiro WAL/SHM activity leaves official cache identity and stamp stable", { timeout: 30_000 }, async (t) => {
  const home = await temp(t);
  const db = path.join(home, "kiro-cli", "data.sqlite3");
  await fs.mkdir(path.dirname(db));
  await fs.writeFile(db, "main");
  const select = () => officialQuotaTargets(null, { LOCALAPPDATA: home }, home, (row) => row.provider === "kiro");
  const [before] = await select();
  await fs.writeFile(db + "-wal", "new wal payload");
  await fs.writeFile(db + "-shm", "new shm payload");
  const [after] = await select();
  assert.equal(after.accountVerified, true);
  assert.equal(after.accountScope, before.accountScope);
  assert.equal(after.credentialStamp, before.credentialStamp);
});

test("Kimi expires passively and refreshes through ACP on explicit request only", { timeout: 30_000 }, async (t) => {
  const home = await temp(t);
  const dir = path.join(home, "kimi-home");
  const file = path.join(dir, "credentials", "kimi-code.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const initial = JSON.stringify({ access_token: "expired-fixture", refresh_token: "refresh-fixture", expires_at: 1 });
  await fs.writeFile(file, initial);
  const context = {
    region: "kimi", home, env: { KIMI_CODE_HOME: dir },
    readJson: async (name) => JSON.parse(await fs.readFile(name, "utf8")),
    readText: async () => "device-fixture",
    run: async () => assert.fail("passive probe invoked Kimi CLI"),
    fetchJson: async () => assert.fail("passive probe used expired credentials"),
  };
  const passive = await readKimiMiMoQuota(context);
  assert.deepEqual(passive, { status: "refreshable" });
  assert.equal(normalized({ ...passive, windows: [{ label: "Week", usedPercent: 30 }] }).displayMode, "none");
  assert.equal(await fs.readFile(file, "utf8"), initial);
  assert.deepEqual(await readKimiMiMoQuota({ ...context, explicit: true,
    run: async (...args) => {
      assert.deepEqual(args, ["kimi", ["acp"], { acpAuth: true }]);
      await fs.writeFile(file, JSON.stringify({ access_token: "fresh-fixture", expires_at: Date.now() + 60_000 }));
    },
    fetchJson: async (url, { headers }) => {
      assert.equal(url, "https://api.kimi.com/coding/v1/usages");
      assert.equal(headers.Authorization, "Bearer fresh-fixture");
      assert.equal(headers["X-Msh-Device-Id"], "device-fixture");
      return { response: { ok: true }, json: { status: "not_subscribed" } };
    },
  }), { status: "unsubscribed" });
});

test("explicit Kimi ACP auth uses only the handshake and cleans up its session", { timeout: 30_000 }, async (t) => {
  const root = await temp(t);
  const file = path.join(root, "acp.cjs");
  const journal = path.join(root, "rpc.jsonl");
  await fs.writeFile(file, `const fs = require("node:fs");
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  fs.appendFileSync(process.argv[2], line + "\\n");
  const { id, method } = JSON.parse(line);
  const result = method === "initialize" ? { agentCapabilities: { sessionCapabilities: { delete: {} } } } :
    method === "session/new" ? { sessionId: "one" } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`);
  await runQuotaCommand(process.execPath, [file, journal], { acpAuth: true, signal: AbortSignal.timeout(5000) });
  const calls = (await fs.readFile(journal, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(calls.map(({ method }) => method), ["initialize", "session/new", "session/delete"]);
  assert.deepEqual(calls[1].params.mcpServers, []);
  assert.equal(calls[2].params.sessionId, "one");
});

test("MiMo routes OAuth to its cluster and leaves ordinary API keys out of quota requests", { timeout: 30_000 }, async () => {
  let entry = { type: "api", key: "fixture-api-key", metadata: { region: "sgp" } };
  const context = { region: "mimo", home: os.tmpdir(), env: {}, readJson: async () => ({ mimo: entry }),
    fetchJson: async () => assert.fail("non-plan key sent to the quota server") };
  assert.deepEqual(await readKimiMiMoQuota(context), { status: "not_subscribed" });
  entry = {};
  assert.deepEqual(await readKimiMiMoQuota(context), { status: "not_subscribed" });
  for (const region of ["sgp", "cn"]) {
    entry = { type: "oauth", access: "fixture-oauth", metadata: { region } };
    const result = await readKimiMiMoQuota({ ...context, fetchJson: async (url, { headers }) => {
      assert.equal(url, `https://token-plan-${region}.xiaomimimo.com/v1/platform/token_plan`);
      assert.equal(headers.Authorization, "Bearer fixture-oauth");
      return { response: { ok: true }, json: { object: "token_plan", quota: { total_credits: 15, used_credits: 5, remaining_credits: 10 } } };
    } });
    assert.equal(result.windows[0].remaining, 10);
  }
});

test("an unverified account scope never keeps a stale snapshot on failure or timeout", TIMEOUT, async (t) => {
  let mode = "ok";
  const registry = new QuotaRegistry({ providers: { fixture: { read: async ({ signal }) => {
    if (mode === "error") throw new Error("private upstream detail");
    // A synthetic timeout: the registry aborts the probe, exactly like a hung provider would be.
    if (mode === "hang") await new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("probe aborted")), { once: true }));
    return { windows: [{ label: "Quota", usedPercent: 9 }] };
  } } }, run: runQuotaCommand, timeoutMs: 500 });
  t.after(() => registry.close());
  const identity = (scope, accountVerified) => ({ provider: "fixture", region: "cn", profileId: "default",
    accountScope: scope, source: "official_cli", accountVerified });
  const settle = (id) => waitFor(() => !registry.get(id).refreshing);

  const verified = identity("verified", true);
  assert.equal((await registry.refresh(verified)).usageKnown, true);
  await settle(verified);
  mode = "error";
  const kept = await registry.refresh(verified, { force: true });
  assert.equal(kept.stale, true);
  assert.equal(kept.windows[0].usedPercent, 9);
  await settle(verified);

  const unverified = identity("unverified", false);
  mode = "ok";
  assert.equal((await registry.refresh(unverified)).usageKnown, true);
  await settle(unverified);
  mode = "error";
  const dropped = await registry.refresh(unverified, { force: true });
  assert.equal(dropped.status, "error");
  assert.equal(dropped.error, "probe_failed");
  assert.equal(dropped.stale, false);
  assert.equal(dropped.usageKnown, false);
  assert.deepEqual(dropped.windows, []);
  await settle(unverified);

  mode = "ok";
  assert.equal((await registry.refresh(unverified, { force: true })).usageKnown, true);
  await settle(unverified);
  mode = "hang";
  const timedOut = await registry.refresh(unverified, { force: true });
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.usageKnown, false);
  assert.deepEqual(timedOut.windows, []);
});

test("quota registry single-flights by target, keeps stale same-account readings and drains a timed-out child", TIMEOUT, async (t) => {
  let calls = 0;
  let answer = "good";
  const registry = new QuotaRegistry({ providers: { fixture: { read: async ({ run }) => {
    calls++;
    if (answer === "error") throw new Error("private upstream detail");
    if (answer === "hang") await run(process.execPath, ["-e", "setInterval(() => {}, 300)"]);
    return { windows: [{ label: "Quota", usedPercent: 9 }] };
  } } }, run: runQuotaCommand, timeoutMs: 500 });
  t.after(() => registry.close());
  const account = (id) => ({ provider: "fixture", region: "cn", profileId: id, accountScope: id, source: "official_cli" });
  const first = registry.refresh(account("a"));
  assert.equal(first, registry.refresh(account("a")));
  assert.equal(registry.get(account("a")).refreshing, true);
  assert.equal((await first).usageKnown, true);
  await waitFor(() => !registry.get(account("a")).refreshing);
  assert.equal(calls, 1);
  assert.equal(registry.get(account("b")).snapshot, null);
  answer = "error";
  const stale = await registry.refresh(account("a"), { force: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.error, "probe_failed");
  assert.equal(stale.windows[0].usedPercent, 9);
  answer = "hang";
  const timedOut = await registry.refresh(account("b"));
  assert.equal(timedOut.status, "timeout");
  assert.equal(timedOut.usageKnown, false);
  await registry.close();
  assert.equal(registry.inflight.size, 0);
});

test("empty credential domains fail closed, WorkBuddy expiry accepts ISO and seconds, and unverified targets never skip refresh", TIMEOUT, async () => {
  // 1. Empty domains: [] must never permit credential injection.
  const emptyScopeManifest = validateManifest({
    ...manifest,
    allowedDomains: ["api.example.com"],
    credentials: [{ id: "empty_slot", label: "Empty", domains: [] }],
  });
  assert.equal(emptyScopeManifest.credentials[0].domainScoped, true);
  const http = createPluginHttp(emptyScopeManifest, { get: async () => fixtureSecret }, {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async () => ({ status: 200, body: "{}" }),
  });
  await assert.rejects(() => http("https://api.example.com/v1", { credentialSlot: "empty_slot" }), /cannot be used with this domain/);

  const ops = createPluginOperations({ manifest: emptyScopeManifest, credentials: { get: async () => fixtureSecret },
    action: "quota", signal: AbortSignal.timeout(1000), remember() {} });
  await assert.rejects(ops["credentials.get"]("empty_slot"), { pluginCode: "domain_not_allowed" });

  // 2. WorkBuddy expiry supports Unix seconds (< 1e11), milliseconds, and ISO timestamps.
  const futureSec = Math.floor(Date.now() / 1000) + 3600;
  const parsedSec = parseWorkBuddyCredential(JSON.stringify({ accessToken: "tok", expiresAt: futureSec, uid: "u1" }));
  assert.equal(parsedSec.expiresAt, futureSec * 1000);
  const parsedIso = parseWorkBuddyCredential(JSON.stringify({ accessToken: "tok", expiresAt: "2027-06-01T00:00:00Z", uid: "u1" }));
  assert.equal(parsedIso.expiresAt, Date.parse("2027-06-01T00:00:00Z"));
  const parsedPastIso = parseWorkBuddyCredential(JSON.stringify({ accessToken: "tok", expiresAt: "2020-01-01T00:00:00Z", uid: "u1" }));
  assert.ok(parsedPastIso.expiresAt > 0 && parsedPastIso.expiresAt < Date.now());

  // 3. Unverified account identity never skips live refresh via TTL cache.
  let calls = 0;
  const registry = new QuotaRegistry({
    providers: { grok: { source: "official_cli", read: async () => ({ windows: [{ label: "Credits", used: ++calls, limit: 10 }] }) } },
    ttlMs: 60_000,
  });
  const target = { provider: "grok", source: "official_cli", profileId: "default", region: "default", accountScope: "s1", accountVerified: false };
  try {
  const first = await registry.refresh(target);
  const second = await registry.refresh(target);
  assert.equal(calls, 2);
  assert.equal(first.windows[0].used, 1);
  assert.equal(second.windows[0].used, 2);
  assert.equal(registry.get(target).snapshot.stale, true);
  } finally { await registry.close(); }
});

test("Codex token refresh keeps cached quota scoped to the same account", TIMEOUT, async (t) => {
  const root = await temp(t);
  const authPath = path.join(root, "auth.json");
  const store = { dataDir: root, settings: {} };
  const target = async (env = {}) => (await officialQuotaTargets(store, { ...env, CODEX_HOME: root }, root))
    .find((item) => item.provider === "codex");
  await fs.writeFile(authPath, JSON.stringify({ tokens: { account_id: "same-account", access_token: "old" } }));
  const first = await target();
  assert.equal(first.accountVerified, true);
  const now = Date.now();
  const codexEngine = { latestRateLimits: { accountScope: first.codexHome, codexIdentity: first.codexIdentity,
    primary: { remainingPercent: 87 }, fetchedAtMs: now } };
  const registry = new QuotaRegistry({ context: { codexEngine }, now: () => now + 2300 });
  t.after(() => registry.close());
  await fs.writeFile(authPath, JSON.stringify({ tokens: { account_id: "same-account", access_token: "refreshed" } }));
  await fs.utimes(authPath, new Date(now + 1000), new Date(now + 1000));
  const refreshed = await target();
  assert.equal(refreshed.accountScope, first.accountScope);
  assert.notEqual(refreshed.credentialStamp, first.credentialStamp);
  assert.equal(registry.get(refreshed).snapshot.stale, true);
  assert.equal(registry.get(refreshed).snapshot.windows[0].remainingPercent, 87);
  assert.equal(registry.get(refreshed).savedAt, now);
  assert.equal(registry.get(refreshed).ageSec, 2);
  await fs.writeFile(authPath, JSON.stringify({ account_id: "different-account" }));
  const different = await target();
  assert.notEqual(different.accountScope, first.accountScope);
  assert.equal(peekCodexQuota({ codexEngine, ...different }), null);
  await fs.unlink(authPath);
  assert.equal((await target()).accountVerified, false);
  assert.equal((await target({ OPENAI_API_KEY: "sk-fixture" })).accountVerified, true);
});

test("quota commands preserve stderr and recognize MiniMax's structured exit error", TIMEOUT, async () => {
  const run = (_command, _args, options) => runQuotaCommand(process.execPath,
    ["-e", `console.error(JSON.stringify({error:{code:3,message:"No credentials found."}})); process.exitCode=3;`],
    { ...options, signal: AbortSignal.timeout(2000) });
  assert.equal(await runQuotaCommand(process.execPath, ["-e", 'console.error("usage on stderr")'],
    { signal: AbortSignal.timeout(2000) }), "usage on stderr");
  assert.deepEqual(await readMiniMaxQuota({ run, parseJson: parseQuotaJson }),
    { status: "unauthenticated", error: "mmx_not_configured" });
});

test("anchored credential slots inherit declared slot scope and never widen domains or localSign", TIMEOUT, async () => {
  const { derivePluginCredentialAnchor } = await import("../src/core/plugins/account-anchors.mjs");
  const value = JSON.stringify({ accessToken: fixtureSecret, uid: "acct-u1", domain: "www.workbuddy.cn" });
  const hash = derivePluginCredentialAnchor("workbuddy-quota", "cn_oauth", value);
  assert.match(hash, /^[a-f0-9]{12,64}$/);
  const anchored = `acct:cn_oauth:${hash}`;
  const wbManifest = validateManifest({
    ...manifest, id: "workbuddy-quota", allowedDomains: ["www.workbuddy.cn", "www.workbuddy.ai"],
    credentials: [{ id: "cn_oauth", label: "CN OAuth", domains: ["www.workbuddy.cn"] }],
  });
  const vault = new Map([[anchored, value]]);
  const credentials = { get: async (_id, slot) => vault.get(slot) ?? null };
  const http = createPluginHttp(wbManifest, credentials, {
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: async (_url, { headers }) => {
      assert.equal(headers.authorization, `Bearer ${fixtureSecret}`);
      return { status: 200, body: "{}" };
    },
  });
  assert.equal((await http("https://www.workbuddy.cn/summary",
    { credentialSlot: anchored, credentialMode: "workbuddy" })).slot, anchored);
  await assert.rejects(http("https://www.workbuddy.ai/summary",
    { credentialSlot: anchored, credentialMode: "workbuddy" }), { pluginCode: "domain_not_allowed" });
  await assert.rejects(http("https://www.workbuddy.cn/summary",
    { credentialSlot: "acct:undeclared:" + hash, credentialMode: "workbuddy" }), /Undeclared/);
});
