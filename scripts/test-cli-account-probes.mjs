import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createHash } from "node:crypto";

import { listAllExtensibleCliDefs, sanitizeCustomCliEngine } from "../src/core/cli-registry.mjs";
import { clearCliAccountCache, probeCliAccountInfo, resolveProfileDir } from "../src/core/cli-profiles.mjs";
import { readAccountMeta } from "../src/core/cli-profiles/account-fields.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { createDashboardMethods } from "../src/core/orchestrator/dashboard.mjs";
import { detectEngines } from "../src/core/paths.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { isRetiredCliModelId } from "../src/core/store/model-refs.mjs";
import { handleCliAndProfiles } from "../src/daemon/routes/cli-and-profiles.mjs";
import { accountIdentity, createAccountSection } from "../src/desktop-ui/modals/cli-detail/accounts.js";
import { esc, maskPrivacyText } from "../src/desktop-ui/core/formatting.js";
import { setState, ui } from "../src/desktop-ui/core/ui-state.js";

globalThis.window = { matchMedia: () => ({ matches: false }) };
const { renderCliAccountCards } = await import("../src/desktop-ui/core/provider-engines.js").finally(() => {
  delete globalThis.window;
});

const definitions = listAllExtensibleCliDefs();
const definition = (id) => definitions.find((entry) => entry.id === id);
const timeout = 12_000;
const secret = "test-fixture-credential";
const L = (_zh, en) => en;

function put(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
const json = (file, contents) => put(file, JSON.stringify(contents));

async function fixture(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-cli-probes-"));
  const binDir = path.join(root, "bin");
  const home = path.join(root, "home");
  const local = path.join(home, "AppData", "Local");
  fs.mkdirSync(binDir);
  fs.mkdirSync(local, { recursive: true });
  const env = {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: local, APPDATA: path.join(home, "AppData", "Roaming"),
    PATH: binDir, CODEX_HOME: undefined, DSH_HOME: undefined, GEMINI_CLI_HOME: undefined, QWEN_CODE_HOME: undefined,
    XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, JUNIE_API_KEY: undefined, JUNIE_AUTH_TOKEN: undefined,
    CODEARTS_CLI_AK: undefined, CODEARTS_CLI_SK: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined,
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const apply = (values) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    apply(env);
    clearCliAccountCache();
    await task({ root, home, local, binDir });
  } finally {
    apply(saved);
    clearCliAccountCache();
    setState(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function cli(binDir, name, code = 'console.log("fixture 1.0.0");') {
  const script = put(path.join(binDir, name + ".cjs"), code);
  if (process.platform === "win32") {
    return put(path.join(binDir, name + ".cmd"), '@echo off\r\n"' + process.execPath + '" "%~dp0' + name + '.cjs" %*\r\n');
  }
  const command = put(path.join(binDir, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n');
  fs.chmodSync(command, 0o700);
  return command;
}

async function probe(id, def, dir = "", hints = {}) {
  clearCliAccountCache(id);
  const account = await probeCliAccountInfo(id, def || definition(id), dir, hints);
  assert.ok(!JSON.stringify(account).includes(secret));
  return account;
}

await test("CodeBuddy reads flat and wrapped extension accounts only in their own profile", { timeout }, () => fixture(async ({ root, local }) => {
  const extension = path.join("CodeBuddyExtension", "Data", "Public", "auth", "Tencent-Cloud.coding-copilot.info");
  json(path.join(local, extension), { uid: "default-user", nickname: "Personal", type: "personal" });
  const profile = path.join(root, "work");
  json(path.join(profile, ".codebuddy", "local_storage", "random.json"), { config: "not a login" });
  assert.equal((await probe("codebuddy", null, profile)).loggedIn, false);
  const file = path.join(profile, "AppData", "Local", extension);
  json(file, { account: { uid: 123456, uin: "100012345", nickname: "Work", type: "enterprise" }, lastLogin: true, token: secret });
  const work = await probe("codebuddy", null, profile);
  assert.deepEqual([work.loggedIn, work.nickname, work.uid, work.uin, work.planType], [true, "Work", "123456", "100012345", "enterprise"]);
  json(file, { uid: "stale", lastLogin: false });
  assert.equal((await probe("codebuddy", null, profile)).loggedIn, false);
  assert.equal((await probe("codebuddy")).uid, "default-user");
}));

await test("CodeArts requires its executable and a complete AK/SK pair or its own credentials", { timeout }, () => fixture(async ({ home, root, binDir }) => {
  const shared = path.join(home, ".local", "share", "opencode", "auth.json");
  json(shared, { openai: { type: "api", key: secret } });
  const def = { command: cli(binDir, "fixture-codearts") };
  assert.equal((await probe("codearts", def)).loggedIn, false);
  process.env.CODEARTS_CLI_AK = secret;
  assert.equal((await probe("codearts", def)).loggedIn, false);
  process.env.CODEARTS_CLI_SK = secret;
  assert.equal((await probe("codearts", { command: path.join(root, "missing.exe") })).loggedIn, false);
  assert.equal((await probe("codearts", def)).loginMethod, "huawei_aksk");
  delete process.env.CODEARTS_CLI_AK;
  delete process.env.CODEARTS_CLI_SK;
  const local = path.join(home, ".codeartsdoer", "auth.json");
  json(local, { "codearts-unrelated": { token: secret }, codearts: {} });
  assert.equal((await probe("codearts", def)).loggedIn, false);
  json(local, { codearts: { type: "api", key: secret } });
  assert.equal((await probe("codearts", def)).loggedIn, true);
  const isolated = path.join(root, "isolated");
  assert.equal((await probe("codearts", def, isolated)).loggedIn, false);
  json(path.join(isolated, "data", "opencode", "auth.json"), { codearts: { type: "oauth", refresh: secret } });
  assert.equal((await probe("codearts", def, isolated)).loggedIn, true);
}));

await test("Doubao reads offline and isolated IDs without borrowing the live account", { timeout }, () => fixture(async ({ root, home, local, binDir }) => {
  const live = process.platform === "win32" ? path.join(local, "doubao_cli") : path.join(home, ".doubao");
  const def = { command: cli(binDir, "fixture-doubao", 'console.log("Logged in");') };
  json(path.join(live, "doubao-cli-pc-login", "account"), { user_id: 123456789 });
  const account = await probe("doubao", def);
  assert.equal(account.loggedIn, true);
  assert.equal(account.userId, "123456789");
  const missing = await probe("doubao", { command: path.join(root, "missing.exe") });
  assert.deepEqual([missing.loggedIn, missing.userId], [false, "123456789"]);
  const profile = resolveProfileDir(root, "doubao", "work");
  assert.equal((await probe("doubao", def, profile, { dataDir: root })).loggedIn, false);
  const vault = path.join(profile, "doubao-cli-pc-login");
  json(path.join(vault, "account"), { user_id: "work-id" });
  assert.equal((await probe("doubao", def, profile, { dataDir: root })).loggedIn, false);
  json(path.join(vault, "work-id", "db_storage.json"), { values: { cookie: "sessionid=fixture-session" } });
  assert.deepEqual(
    (({ userId, loggedIn }) => [userId, loggedIn])(await probe("doubao", def, profile, { dataDir: root })),
    ["work-id", true]
  );
  // Storage without any sign-in cookie is not a session, even though the uid is known.
  json(path.join(vault, "work-id", "db_storage.json"), { values: { theme: "dark" } });
  assert.deepEqual(
    (({ userId, loggedIn }) => [userId, loggedIn])(await probe("doubao", def, profile, { dataDir: root })),
    ["work-id", false]
  );
  // No stale `account` file at all: the uid directory itself is the identity source.
  json(path.join(vault, "work-id", "db_storage.json"), { values: { cookie: "sessionid=fixture-session" } });
  fs.rmSync(path.join(vault, "account"));
  assert.deepEqual(
    (({ userId, loggedIn }) => [userId, loggedIn])(await probe("doubao", def, profile, { dataDir: root })),
    ["work-id", true]
  );
  json(path.join(path.dirname(profile), "active.json"), { activeProfileId: "work" });
  assert.equal((await probe("doubao", def, "", { dataDir: root })).loggedIn, false);
  assert.equal((await probe("doubao", def, profile, { dataDir: root })).userId, "123456789");
}));

await test("Codex retains OAuth provenance and ignores stale settings without credentials", { timeout }, () => fixture(async ({ root }) => {
  const file = path.join(root, "auth.json");
  const claims = { email: "owner@example.test", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } };
  const auth = {
    auth_mode: "chatgpt", last_refresh: "2026-12-07T12:34:56Z",
    oauth_provenance: { account_id: "account-12345", login_owner_id: "owner-98765" },
    tokens: { id_token: "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture", access_token: secret },
  };
  json(file, auth);
  const signedIn = await probe("codex", null, root);
  assert.deepEqual(
    [signedIn.loggedIn, signedIn.accountId, signedIn.userId, signedIn.loginOwnerId, signedIn.lastRefresh, signedIn.authMode, signedIn.planType],
    [true, "account-12345", "owner-98765", "owner-98765", auth.last_refresh, "chatgpt", "plus"]
  );
  delete auth.tokens;
  json(file, auth);
  assert.equal((await probe("codex", null, root)).loggedIn, false);
}));

await test("OpenCode separates an OAuth session, API-key config, and unrelated cache", { timeout }, () => fixture(async ({ home }) => {
  const config = path.join(home, ".config", "opencode");
  const data = path.join(home, ".local", "share", "opencode", "auth.json");
  put(path.join(config, "cache.log"), "unrelated");
  json(data, { oauth: { type: "oauth", refresh: "" } });
  // No usable credential: OpenCode still runs its free model tier, so it is ready — but it
  // never claims a login session.
  const free = await probe("opencode");
  assert.deepEqual([free.loggedIn, free.noAuthRequired, free.status], [false, true, "ready"]);
  // A configured private model without credentials is NOT the free tier: it must ask for
  // sign-in instead of inheriting the bare-install ready verdict.
  put(path.join(config, "opencode.json"), '{ "model": "myprivate/gpt-x" }');
  const privateModel = await probe("opencode");
  assert.deepEqual([privateModel.loggedIn, privateModel.noAuthRequired, privateModel.status],
    [false, false, "local_config"]);
  // An explicit free-tier model stays ready without any account.
  put(path.join(config, "opencode.json"), '{ "model": "opencode/deepseek-v4.1-flash-free" }');
  const freeModel = await probe("opencode");
  assert.deepEqual([freeModel.loggedIn, freeModel.noAuthRequired, freeModel.status], [false, true, "ready"]);
  fs.rmSync(path.join(config, "opencode.json"));
  // [#43-fix-1] A commented-out free model must never outrank the real top-level private
  // model: JSONC comments (line and block) are not configuration.
  put(path.join(config, "opencode.json"),
    '// "model": "opencode/deepseek-v4.1-flash-free"\n{ "model": "myprivate/gpt-x" }');
  const lineCommented = await probe("opencode");
  assert.deepEqual([lineCommented.loggedIn, lineCommented.noAuthRequired, lineCommented.status],
    [false, false, "local_config"]);
  put(path.join(config, "opencode.json"),
    '/* "model": "opencode/deepseek-v4.1-flash-free", */\n{ "model": "myprivate/gpt-x", }');
  const blockCommented = await probe("opencode");
  assert.deepEqual([blockCommented.loggedIn, blockCommented.noAuthRequired, blockCommented.status],
    [false, false, "local_config"]);
  // Slashes and a fake "model" inside string values are data, not comments or config;
  // the real top-level private model still decides.
  put(path.join(config, "opencode.json"),
    '{"homepage":"https://example.com/a/*not-a-comment*/b","note":"\\"model\\": \\"opencode/deepseek-v4.1-flash-free\\"","model":"myprivate/gpt-x"}');
  const stringFake = await probe("opencode");
  assert.deepEqual([stringFake.loggedIn, stringFake.noAuthRequired, stringFake.status],
    [false, false, "local_config"]);
  // Only the effective TOP-LEVEL model counts: a nested agent model appearing earlier in
  // the file must not shadow the configured free default (and vice versa).
  put(path.join(config, "opencode.json"),
    '{ "agent": { "build": { "model": "myprivate/gpt-x" } }, "model": "opencode/deepseek-v4.1-flash-free", }');
  const nestedShadow = await probe("opencode");
  assert.deepEqual([nestedShadow.loggedIn, nestedShadow.noAuthRequired, nestedShadow.status],
    [false, true, "ready"]);
  // Trailing commas and a trailing comment after the real free model stay valid config.
  put(path.join(config, "opencode.json"),
    '{ "model": "opencode/deepseek-v4.1-flash-free", } // "model": "myprivate/gpt-x"');
  const trailing = await probe("opencode");
  assert.deepEqual([trailing.loggedIn, trailing.noAuthRequired, trailing.status], [false, true, "ready"]);
  // A config file that exists but cannot be parsed is fail-closed: never infer free tier.
  put(path.join(config, "opencode.json"), '{ "model": "opencode/deepseek-v4.1-flash-free",,, }');
  const unparsable = await probe("opencode");
  assert.deepEqual([unparsable.loggedIn, unparsable.noAuthRequired, unparsable.status],
    [false, false, "local_config"]);
  fs.rmSync(path.join(config, "opencode.json"));
  json(data, { provider: { type: "api", key: secret } });
  const apiKey = await probe("opencode");
  assert.deepEqual([apiKey.loggedIn, apiKey.localConfigOnly, apiKey.noAuthRequired, apiKey.status],
    [false, true, false, "local_config"]);
  put(path.join(config, "opencode.jsonc"), '{ "model": "provider/model" }');
  json(data, { oauth: { type: "oauth", refresh: secret } });
  const oauth = await probe("opencode");
  assert.deepEqual([oauth.loggedIn, oauth.localConfigOnly, oauth.noAuthRequired, oauth.status],
    [true, false, false, "ready"]);
}));

await test("MiniMax prefers valid isolated static auth to CLI status and falls back with the isolation overlay", { timeout }, () => fixture(async ({ root, binDir }) => {
  const file = path.join(root, "profile", ".minimax", "auth", "prod", "en", "mcode-public", "auth.json");
  const home = path.join(root, "profile");
  const off = { command: cli(binDir, "mcode-off", 'console.log("minimax_oauth not active");') };
  const on = { command: cli(binDir, "mcode-on", 'console.log(require("path").basename(process.env.HOME) === "profile" ? "minimax_oauth active" : "minimax_oauth disabled");') };
  json(file, { refreshToken: secret, planType: "plus" });
  const valid = await probe("minimax", off, home);
  assert.deepEqual([valid.loggedIn, valid.detail, valid.planType], [true, "global", "plus"]);
  json(file, { bad: "long unrelated metadata should not count" });
  assert.equal((await probe("minimax", off, home)).loggedIn, false);
  assert.equal((await probe("minimax", on, home)).loggedIn, true);
  assert.equal((await probe("minimax", on)).loggedIn, false);
  // A record whose only access token is known-expired is a dead session, not a sign-in:
  // the probe must say so distinctly instead of reporting ready.
  json(file, { records: { r: { accessToken: secret, expiresAtMs: Date.now() - 60_000 } } });
  const expired = await probe("minimax", off, home);
  assert.deepEqual([expired.loggedIn, expired.tokenExpired, expired.status], [false, true, "logged_out"]);
}));

await test("DSH only accepts a valid account grant, returning its eight-character hash", { timeout }, () => fixture(async ({ root }) => {
  const file = path.join(root, ".credentials.yaml");
  put(file, 'version: 1\nrecords: {deepseek-account-platform/device: {kind: grant, payload: {id: fixture}}}\n');
  assert.equal((await probe("deepseek-harness", null, root)).loggedIn, false);
  const issuer = "https://example.test";
  put(file, "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      issuer: " + issuer + "\n      token: " + secret + "\n");
  const signedIn = await probe("deepseek-harness", null, root);
  const expected = createHash("sha256").update(JSON.stringify([issuer, secret])).digest("hex").slice(0, 8);
  assert.deepEqual([signedIn.loggedIn, signedIn.accountFingerprint], [true, expected]);
}));

await test("Kiro retries flat whoami, rejects a logged-out response, and reads SQLite without modifying it", { timeout }, () => fixture(async ({ root, local, binDir }) => {
  const flat = { command: cli(binDir, "kiro-flat", [
    'if (process.argv.includes("--format")) { console.error("unknown option"); process.exit(2); }',
    'console.log("Logged in with Google\\nEmail: kira@example.test");',
  ].join("\n")) };
  assert.equal((await probe("kiro", flat)).email, "kira@example.test");
  const failed = { command: cli(binDir, "kiro-offline", 'console.error("timeout: contact help@example.test"); process.exit(2);') };
  assert.equal((await probe("kiro", failed)).loggedIn, false);
  const dbPath = path.join(local, "kiro-cli", "data.sqlite3");
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch {}
  if (sqlite) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new sqlite.DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
      db.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:device", secret);
      assert.equal((await probe("kiro", failed)).loggedIn, false);
      db.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:odic:token", secret);
    } finally { db.close(); }
    const before = fs.readFileSync(dbPath);
    assert.equal((await probe("kiro", failed)).loggedIn, true);
    assert.deepEqual(fs.readFileSync(dbPath), before);
    assert.deepEqual(fs.readdirSync(path.dirname(dbPath)), ["data.sqlite3"]);
    const signedOut = { command: cli(binDir, "kiro-signed-out", 'console.log("Not logged in");') };
    assert.equal((await probe("kiro", signedOut)).loggedIn, false);
    assert.equal((await probe("kiro", failed, path.join(root, "isolated"))).loggedIn, false);
  } else {
    put(dbPath, "SQLite unavailable on this Node version");
    assert.equal((await probe("kiro", failed)).loggedIn, false);
  }
}));

await test("Kiro probing a live WAL-mode database leaves every real file untouched", { timeout }, () => fixture(async ({ local, binDir }) => {
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch {
    // node:sqlite is unavailable on this Node build; nothing to probe.
    return;
  }
  const dir = path.join(local, "kiro-cli");
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "data.sqlite3");
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    // Keep the connection open: a running kiro-cli holds -wal/-shm in WAL mode.
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare("INSERT INTO auth_kv VALUES (?, ?)").run("kirocli:odic:token", JSON.stringify({ access_token: secret }));
    const failing = { command: cli(binDir, "kiro-wal-offline", 'console.error("timeout: workspace busy"); process.exit(2);') };
    const fingerprint = () => fs.readdirSync(dir).sort().map((name) => {
      const stat = fs.statSync(path.join(dir, name));
      return [name, stat.size, stat.mtimeMs];
    });
    const before = fingerprint();
    assert.deepEqual(before.map(([name]) => name), ["data.sqlite3", "data.sqlite3-shm", "data.sqlite3-wal"]);
    const account = await probe("kiro", failing);
    assert.equal(account.loggedIn, true);
    assert.equal(account.detail, "kiro-cli/data.sqlite3");
    assert.deepEqual(fingerprint(), before, "probing must not create, resize or touch any Kiro file");
  } finally {
    db.close();
  }
}));

await test("Junie requires credential evidence and ignores placeholders and stale discovery", { timeout }, () => fixture(async ({ home, binDir }) => {
  const dir = path.join(home, ".junie");
  fs.mkdirSync(dir);
  assert.equal((await probe("junie")).loggedIn, false);
  json(path.join(dir, "settings.json"), { authMethod: "jetbrains", accessToken: "" });
  const marker = put(path.join(dir, ".secure_storage_available"), "");
  assert.equal((await probe("junie")).loggedIn, false);
  assert.equal((await probe("junie", null, "", { dynamicModelCount: 1 })).loggedIn, true);
  assert.equal((await probe("junie", null, "", { probeAlive: true })).loggedIn, true);
  fs.rmSync(marker);
  assert.equal((await probe("junie", null, "", { dynamicModelCount: 1 })).loggedIn, false);
  put(marker, "");
  clearCliAccountCache("junie");
  assert.equal((await probeCliAccountInfo("junie", definition("junie"))).loggedIn, false);
  assert.equal((await probeCliAccountInfo("junie", definition("junie"), "", { dynamicModelCount: 1 })).loggedIn, true);

  const runner = { cliModelProbes: new Map() };
  const methods = createCliEnginesMethods(() => ({ emitStateChange() {} })).private;
  const placeholder = { id: "cli:junie:default", isDefault: true };
  const model = { id: "cli:junie:concrete", isDefault: false };
  const engine = {
    latestModels: [], modelsFetchedAt: 0,
    descriptor: { command: cli(binDir, "junie-catalog", 'console.log(JSON.stringify({models:[{id:"catalog-only"}]}));') },
    async listModels() { this.modelsFetchedAt += 1; return this.latestModels = [placeholder]; },
  };
  const discover = async () => {
    methods.startCliModelProbe.call(runner, "junie", engine, true);
    await runner.cliModelProbes.get("junie");
  };
  await discover();
  assert.ok(engine.junieCatalog.some((entry) => entry.id === "cli:junie:catalog-only"));
  assert.equal(engine.accountModelCount, 0);
  engine.listModels = async () => { engine.modelsFetchedAt += 1; return engine.latestModels = [placeholder, model]; };
  await discover();
  assert.equal(engine.accountModelCount, 1);
  engine.listModels = async (_force, options) => {
    if (options?.freshOnly) throw new Error("Junie discovery failed");
    return engine.latestModels;
  };
  await discover();
  assert.equal(engine.accountModelCount, 0);
}));

await test("Gemini and Qwen model catalogs leave logged-out accounts unsigned; real OAuth turns them ready", { timeout }, () => fixture(async ({ root, home, binDir }) => {
  const ids = ["gemini", "qwen"];
  for (const id of ids) {
    cli(binDir, id);
    json(path.join(home, "." + id, "settings.json"), { model: "public-model" });
    json(path.join(home, "." + id, "oauth_creds.json"), { access_token: "" });
  }
  const store = new RelayStore(path.join(root, "store"));
  const context = {
    store, engines: { codex: { latestModels: [] }, "deepseek-harness": { latestModels: [] } },
    telemetry: { getSummary: () => ({}) }, cliModelProbes: new Map(), cliAccountProbes: new Map(),
    cliAccountSnapshots: new Map(), extensibleEngines: new Map(),
  };
  const publicModel = (id) => ({ id: "cli:" + id + ":public", isDefault: false });
  const ops = {
    getEngine: (id) => ({ listModels() { return this.latestModels; }, latestModels: [publicModel(id)], modelsFetchedAt: Date.now() }),
    runningJobs: () => [], recentJobs: () => [], interruptedJobs: () => [], emitStateChange() {},
  };
  const methods = createCliEnginesMethods(() => ops);
  for (const key of ["getCliAccountSnapshot", "startCliAccountProbe", "startCliModelProbe"]) {
    ops[key] = methods.private[key].bind(context);
  }
  context.invalidateCliCaches = methods.public.invalidateCliCaches;
  const dashboard = createDashboardMethods(() => ops).getDashboardState.bind(context);
  const check = async (signedIn) => {
    const detected = detectEngines(true, store.dataDir, [], { nonBlocking: true });
    for (const id of ids) {
      assert.equal(detected[id].installed, true, id);
      assert.equal(detected[id].loggedIn, signedIn, id);
    }
    await dashboard(true);
    await Promise.all(context.cliAccountProbes.values());
    const state = await dashboard();
    for (const id of ids) {
      assert.equal(state.engines[id].status, signedIn ? "ready" : "unauthenticated", id);
      assert.equal(state.cliSubModels[id][0].id, publicModel(id).id);
      assert.equal(state.cliAccounts[id].loggedIn, signedIn);
    }
    setState(state);
    assert.equal(renderCliAccountCards("gemini").includes("正常可用"), signedIn);
    assert.equal(renderCliAccountCards("qwen").includes("正常可用"), signedIn);
  };
  await check(false);
  for (const id of ids) json(path.join(home, "." + id, "oauth_creds.json"), { refresh_token: secret });
  await check(true);
}));

function accountRoute(store, method, endpoint, body) {
  const url = new URL("http://127.0.0.1/api/cli-engines/" + endpoint);
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = method;
  let status;
  let result;
  const res = { writeHead(code) { status = code; }, end(payload) { result = JSON.parse(payload); } };
  return handleCliAndProfiles({ store, orchestrator: { store }, broadcast() {} }, req, res, url, url.pathname.split("/").filter(Boolean))
    .then((handled) => {
      assert.equal(handled, true);
      assert.equal(status, 200, JSON.stringify(result));
      return result;
    });
}

await test("Account API round-trips a note, login date and fingerprint across store reloads", { timeout }, () => fixture(async ({ root }) => {
  const dataDir = path.join(root, "data");
  const store = new RelayStore(dataDir);
  const { profile } = await accountRoute(store, "POST", "codebuddy/accounts", { label: "Work" });
  const dir = resolveProfileDir(dataDir, "codebuddy", profile.id);
  json(path.join(dir, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "work.info"), {
    uid: "work-123456", nickname: "Sam", type: "enterprise", token: secret,
  });
  const note = "Sales <Emphasis>";
  const patched = await accountRoute(store, "PATCH", "codebuddy/accounts/" + profile.id, { note });
  assert.equal(patched.profile.note, note);
  assert.equal(patched.profiles.find((item) => item.id === profile.id).note, note);
  const reload = new RelayStore(dataDir);
  const accounts = await accountRoute(reload, "GET", "codebuddy/accounts");
  const work = accounts.profiles.find((item) => item.id === profile.id);
  assert.deepEqual([work.note, work.uid, work.planType, work.loggedIn], [note, "work-123456", "enterprise", true]);
  assert.match(work.accountFingerprint, /^[0-9a-f]{8}$/);
  assert.ok(Date.parse(work.lastLoginAt) > 0);
  assert.deepEqual(readAccountMeta(dataDir, "codebuddy", profile.id), {
    note, lastLoginAt: work.lastLoginAt, accountFingerprint: work.accountFingerprint,
  });
  assert.ok(!JSON.stringify(accounts).includes(secret));
  await accountRoute(reload, "PATCH", "codebuddy/accounts/" + profile.id, { note: "" });
  assert.equal(readAccountMeta(dataDir, "codebuddy", profile.id).note, "");
  await accountRoute(reload, "DELETE", "codebuddy/accounts/" + profile.id);
  assert.equal(readAccountMeta(dataDir, "codebuddy", profile.id).accountFingerprint, "");
  await accountRoute(store, "PATCH", "agy/accounts/default", { note: "Main" });
  assert.equal((await accountRoute(store, "GET", "agy/accounts")).account.note, "Main");
}));

await test("Both account views use CSS blur when masked and actual auth for the backup status dot", { timeout }, () => fixture(async () => {
  assert.equal(ui.privacyMask, false);
  const account = {
    loggedIn: true, status: "ready", email: "owner@example.test", userId: "account-12345", planType: "plus",
    note: "<em>work</em>", accountFingerprint: "deadbeef", lastLoginAt: "2026-12-07T12:34:56Z", modelCount: 0,
  };
  assert.equal(accountIdentity("doubao", account, maskPrivacyText, L), "ow***@example.test");
  assert.equal(accountIdentity("doubao", { ...account, email: "" }, maskPrivacyText, L), "Doubao ID ac••••45");
  assert.equal(accountIdentity("codex", { planType: "plus", note: "work", accountFingerprint: "deadbeef" }, maskPrivacyText, L), "plus");
  assert.equal(accountIdentity("codex", { note: "work", accountFingerprint: "deadbeef" }, maskPrivacyText, L), "work");
  // A fingerprint alone is never a user-facing identity: the slot wording (主 / 备N) takes over,
  // and the raw fingerprint only survives as a title-hinted short code without the legacy `#`.
  assert.equal(accountIdentity("codex", { accountFingerprint: "deadbeef" }, maskPrivacyText, L), "");
  assert.equal(accountIdentity("codex", { accountFingerprint: "deadbeef" }, maskPrivacyText, L, "备1"), "备1");

  const def = { id: "default", enabled: true, isDefault: true };
  const backup = { id: "backup", label: "Backup", enabled: true, loggedIn: false, status: "logged_out" };
  const eng = { installed: true, extensible: true };
  const state = { engines: { codebuddy: eng }, cliAccounts: { codebuddy: account }, cliAccountProfiles: { codebuddy: [def, backup] } };
  setState(state);
  let cards = renderCliAccountCards("codebuddy").split(/(?=<div class="cli-account-card)/);
  assert.match(cards[0], /owner@example\.test/);
  assert.doesNotMatch(cards[0], /privacy-blur/);
  ui.privacyMask = true;
  try {
    cards = renderCliAccountCards("codebuddy").split(/(?=<div class="cli-account-card)/);
    assert.match(cards[0], /privacy-blur[^>]*>owner@example\.test/);
    assert.match(cards[1], /dot-inline warn/);
    assert.doesNotMatch(cards[1], /dot-inline ok/);
    backup.loggedIn = true;
    backup.status = "ready";
    cards = renderCliAccountCards("codebuddy").split(/(?=<div class="cli-account-card)/);
    assert.match(cards[1], /dot-inline ok/);

    const ctx = {
      esc, L, iconSvg: () => "", engineLabel: (id) => id, getState: () => state,
      isMasked: () => ui.privacyMask, maskText: maskPrivacyText, engineCooldownModels: () => [],
      renderQuotaBars: () => "", renderLoginBar: () => "", renderInstallBar: () => "", view: {},
    };
    const section = createAccountSection(ctx, { allDiscoveredModels: () => [] });
    const html = section.renderAccountsSection("codebuddy", eng);
    assert.match(html, /PLUS/);
    assert.match(html, /&lt;em&gt;work&lt;\/em&gt;/);
    assert.doesNotMatch(html, /#deadbeef/);
    assert.doesNotMatch(html, /0 models/);
    assert.match(html, /Signed in/);
    assert.match(html, /data-action="cd-rename-profile"/);
    assert.doesNotMatch(html, /owner@example\.test/, "custom note is primary; mask hides the underlying identity");
    assert.doesNotMatch(html, /<em>|\sonclick=/i);
    state.cliAccounts.codebuddy = { status: "error", loggedIn: false };
    assert.match(section.renderAccountsSection("codebuddy", eng), /Retry account check/);
    state.cliAccounts.codebuddy.status = "probing";
    assert.match(section.renderAccountsSection("codebuddy", eng), /Checking account/);
  } finally {
    ui.privacyMask = false;
  }
}));

await test("Five presets have fixed commands and keep new AGY model IDs out of legacy cleanup", { timeout }, () => fixture(async () => {
  const presets = [
    ["agy", "acp", ["acp"], "irm https://antigravity.google/cli/install.ps1 | iex", "agy", ["%LOCALAPPDATA%\\agy\\bin\\agy.exe"]],
    ["copilot", "acp", ["--acp"], "npm install -g @github/copilot", "copilot login", []],
    ["amp", "headless", ["-x", "{prompt}"], "npm install -g @sourcegraph/amp", "amp login", []],
    ["grok", "acp", ["agent", "stdio"], "irm https://x.ai/cli/unified/install.ps1 | iex", "grok", ["%USERPROFILE%\\.grok\\bin\\grok.exe"]],
    ["mimo", "acp", ["acp"], "npm install -g @mimo-ai/cli", "mimo auth login", []],
  ];
  assert.equal(new Set(definitions.map((entry) => entry.id)).size, definitions.length);
  for (const [id, protocol, args, installCmd, loginCmd, windowsPaths] of presets) {
    const preset = definition(id);
    assert.deepEqual(
      [preset.command, preset.protocol, preset.args, preset.installCmd, preset.loginCmd, preset.windowsPaths],
      [id, protocol, args, installCmd, loginCmd, windowsPaths],
    );
    assert.equal(preset.capabilities.models, protocol === "acp");
    assert.equal(sanitizeCustomCliEngine({ ...preset, name: preset.labelEn }).ok, false);
    assert.equal(isRetiredCliModelId("cli:" + id + ":default"), false);
  }
  assert.equal(isRetiredCliModelId("cli-agy-default"), true);
  assert.equal(isRetiredCliModelId("cli:antigravity:default"), true);
  assert.equal(definition("antigravity"), undefined);
}));
