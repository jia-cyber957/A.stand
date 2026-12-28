/**
 * Scenario: CLI profile isolation, account parsers and login launch specs.
 *
 * Every CLI engine that supports multiple accounts gets its own profile
 * directory; the parsers must only ever expose non-sensitive identity fields.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLoginLaunchSpec, resolveLoginAutoOpen } from "../../../src/core/cli-login.mjs";
import {
  buildProfileLaunchOverlay,
  ensureCodeArtsProfileReady,
  ensureProfileDirReady,
  parseDoubaoAuthStatus,
  parseJunieListModels,
  parseKiroWhoami,
  parseMiniMaxProviderList,
  parseQoderStatus,
  resolveProfileDir,
  supportsMultiAccountIsolation,
} from "../../../src/core/cli-profiles.mjs";

export async function runProfileScenarios({ test }) {
  await test("profile isolation matrix, safe paths and launch overlays", () => {
    const trueIds = ["codex", "deepseek-harness", "qoder", "qoder-cn", "opencode", "codebuddy", "minimax", "doubao", "junie", "kiro", "codearts"];
    for (const id of trueIds) assert.equal(supportsMultiAccountIsolation(id), true, id);
    for (const id of ["kimi", "qwen", "gemini", "cursor-cli", "claude-code"]) {
      assert.equal(supportsMultiAccountIsolation(id), false, id);
    }

    const base = path.resolve(os.tmpdir(), "astand-profile-root");
    const codexDir = resolveProfileDir(base, "codex", "work-2");
    assert.equal(codexDir, path.join(base, "cli-profiles", "codex", "work-2"));
    for (const bad of ["../escape", "a/b", "..", ".", "Work", "a b", ""]) {
      assert.throws(() => resolveProfileDir(base, "qoder", bad), /Invalid CLI profile id/, bad);
    }
    assert.throws(() => resolveProfileDir(base, "../codex", "work"), /Invalid CLI engine id/);

    const codex = buildProfileLaunchOverlay("codex", codexDir);
    assert.deepEqual(codex.env, { CODEX_HOME: codexDir });
    assert.deepEqual(codex.extraArgs, []);
    const dsh = buildProfileLaunchOverlay("deepseek-harness", codexDir);
    assert.deepEqual(dsh.env, { DSH_HOME: codexDir });
    const qoder = buildProfileLaunchOverlay("qoder", codexDir);
    assert.deepEqual(qoder.extraArgs, ["--config-dir", codexDir]);
    assert.deepEqual(qoder.env, {});
    const opencode = buildProfileLaunchOverlay("opencode", codexDir);
    assert.deepEqual(opencode.env, { XDG_CONFIG_HOME: codexDir });
    const cb = buildProfileLaunchOverlay("codebuddy", codexDir);
    assert.equal(cb.env.HOME, codexDir);
    assert.equal(cb.env.USERPROFILE, codexDir);
    const mm = buildProfileLaunchOverlay("minimax", codexDir);
    assert.equal(mm.env.HOME, codexDir);
    assert.equal(mm.env.USERPROFILE, codexDir);
    assert.deepEqual(buildProfileLaunchOverlay("doubao", codexDir), { env: {}, extraArgs: [] });

    const originalJavaOpts = process.env.JAVA_TOOL_OPTIONS;
    process.env.JAVA_TOOL_OPTIONS = "-Xmx256m";
    try {
      const junie = buildProfileLaunchOverlay("junie", codexDir);
      assert.equal(junie.env.JUNIE_DATA, path.join(os.homedir(), ".local", "share", "junie"));
      assert.equal(junie.env.HOME, codexDir);
      assert.equal(junie.env.USERPROFILE, codexDir);
      assert.equal(junie.env.JAVA_TOOL_OPTIONS, `-Xmx256m -Duser.home=${codexDir}`);
      assert.deepEqual(junie.extraArgs, []);
    } finally {
      if (originalJavaOpts === undefined) delete process.env.JAVA_TOOL_OPTIONS;
      else process.env.JAVA_TOOL_OPTIONS = originalJavaOpts;
    }
    const junieClean = buildProfileLaunchOverlay("junie", codexDir);
    assert.ok(!/\s{2,}/.test(junieClean.env.JAVA_TOOL_OPTIONS), "JAVA_TOOL_OPTIONS must be appended cleanly");
    assert.ok(junieClean.env.JAVA_TOOL_OPTIONS.endsWith(`-Duser.home=${codexDir}`));

    const kiro = buildProfileLaunchOverlay("kiro", codexDir);
    assert.equal(kiro.env.HOME, codexDir);
    assert.equal(kiro.env.USERPROFILE, codexDir);
    assert.equal(kiro.env.LOCALAPPDATA, path.join(codexDir, "AppData", "Local"));
    assert.equal(kiro.env.APPDATA, path.join(codexDir, "AppData", "Roaming"));

    const codearts = buildProfileLaunchOverlay("codearts", codexDir);
    assert.equal(codearts.env.HOME, codexDir);
    assert.equal(codearts.env.USERPROFILE, codexDir);
    assert.equal(codearts.env.XDG_DATA_HOME, path.join(codexDir, "data"));
    assert.equal(codearts.env.XDG_CONFIG_HOME, path.join(codexDir, "config"));
    assert.equal(codearts.env.XDG_STATE_HOME, path.join(codexDir, "state"));
    assert.equal(codearts.env.XDG_CACHE_HOME, path.join(codexDir, "cache"));
  });

  await test("kiro/codearts profile dirs are created before first spawn", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "astand-profile-ready-"));
    try {
      const kiroDir = resolveProfileDir(base, "kiro", "work");
      const kiroReady = ensureProfileDirReady("kiro", kiroDir);
      assert.equal(kiroReady.ok, true);
      assert.equal(fs.existsSync(path.join(kiroDir, "AppData", "Local")), true);
      assert.equal(fs.existsSync(path.join(kiroDir, "AppData", "Roaming")), true);

      const codeartsDir = resolveProfileDir(base, "codearts", "work");
      const settingsFile = ensureCodeArtsProfileReady(codeartsDir);
      assert.equal(fs.existsSync(settingsFile), true);
      const settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      assert.deepEqual(settings.security.folderTrust, { enabled: false });
      assert.deepEqual(settings.security.trustedFolders, []);

      const ready = ensureProfileDirReady("codearts", codeartsDir);
      assert.equal(ready.ok, true);
      assert.equal(fs.existsSync(path.join(codeartsDir, "data", "opencode", "settings.json")), true);
      assert.equal(fs.existsSync(path.join(codeartsDir, "cache")), true);
      // Pre-existing settings are never overwritten by a later launch.
      fs.writeFileSync(settingsFile, JSON.stringify({ security: { folderTrust: { enabled: true } } }), "utf8");
      ensureCodeArtsProfileReady(codeartsDir);
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, "utf8")).security.folderTrust.enabled, true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  await test("account parsers expose only non-sensitive identity fields", () => {
    const qoder = parseQoderStatus("Username: alice\nEmail: alice@example.com\nLogin Method: oauth\nToken: sk-secret-value");
    assert.equal(qoder.username, "alice");
    assert.equal(qoder.email, "alice@example.com");
    assert.equal(qoder.loginMethod, "oauth");
    assert.equal(qoder.loggedIn, true);
    assert.ok(!JSON.stringify(qoder).includes("sk-secret-value"));

    const doubao = parseDoubaoAuthStatus('{"user_id":"u-123","email":"u@example.com"}');
    assert.equal(doubao.userId, "u-123");
    assert.equal(doubao.loggedIn, true);
    assert.ok(!JSON.stringify(doubao).includes("token"));

    assert.equal(parseMiniMaxProviderList("minimax_oauth   active   default").loggedIn, true);
    assert.equal(parseMiniMaxProviderList("minimax_oauth   disabled").loggedIn, false);

    assert.equal(parseKiroWhoami('{"account":null}').loggedIn, false);
    assert.equal(parseKiroWhoami("error: timed out waiting for connection").loggedIn, false);
    const kiro = parseKiroWhoami(
      'warning: log line before payload\n{"account":{"emailAddress":"dev@example.com","userName":"dev","accessToken":"sk-secret-value","accountName":"Example Org"}}'
    );
    assert.equal(kiro.loggedIn, true);
    assert.equal(kiro.email, "dev@example.com");
    assert.equal(kiro.username, "dev");
    assert.equal(kiro.loginMethod, "kiro");
    assert.ok(!JSON.stringify(kiro).includes("sk-secret-value"));
    assert.ok(!JSON.stringify(kiro).includes("accessToken"));
  });

  await test("junie model catalog parser tolerates the JVM log prefix", () => {
    const text = [
      "Cannot initialize file logging (pid=38208): FILE appender is missing or not started",
      "Logback error: openFile(...) call failed.: FileNotFoundException (拒绝访问。)",
      '{"models":[{"id":"junie-lite","displayName":"Junie Lite","default":true},',
      '{"id":"claude-sonnet-5-5","displayName":"Claude Sonnet 5.5"}]}',
    ].join("\n");
    const models = parseJunieListModels(text);
    assert.equal(models.length, 2);
    assert.deepEqual(
      models.map((m) => [m.id, m.modelName, m.isDefault]),
      [
        ["cli:junie:junie-lite", "junie-lite", false],
        ["cli:junie:claude-sonnet-5-5", "claude-sonnet-5-5", false],
      ]
    );
    assert.equal(parseJunieListModels("no json here").length, 0);
    assert.deepEqual(parseJunieListModels('{"models":[]}'), []);
  });

  await test("qoder login never double-opens while minimax/others keep auto-open", () => {
    const fakeResolver = () => ({ command: process.execPath, useShell: false });
    const qoderDef = { command: "qodercli", loginCmd: "qodercli login" };
    const qoderSpec = buildLoginLaunchSpec("qoder", qoderDef, "cn", "C:\\profiles\\work", fakeResolver);
    assert.equal(qoderSpec.ok, true);
    assert.deepEqual(qoderSpec.args, ["--config-dir", "C:\\profiles\\work", "login"]);
    assert.equal(qoderSpec.autoOpen, false);
    assert.equal(resolveLoginAutoOpen("qoder", true), false);

    const minimaxSpec = buildLoginLaunchSpec("minimax", { command: "mcode" }, "global", "", fakeResolver);
    assert.equal(minimaxSpec.autoOpen, true);
    assert.deepEqual(minimaxSpec.args, ["login", "--no-browser", "--region", "global"]);

    const codexSpec = buildLoginLaunchSpec("codex", { command: "codex", loginCmd: "codex login" }, "cn", "C:\\profiles\\codex", fakeResolver);
    assert.equal(codexSpec.env.CODEX_HOME, "C:\\profiles\\codex");
    assert.deepEqual(codexSpec.args, ["login"]);
  });

  await test("junie/kiro/codearts login specs use native auth protocols", () => {
    const fakeResolver = () => ({ command: process.execPath, useShell: false });
    const profileDir = "C:\\profiles\\work";

    const junie = buildLoginLaunchSpec("junie", { command: "junie", loginCmd: "junie" }, "cn", profileDir, fakeResolver);
    assert.equal(junie.ok, true);
    assert.equal(junie.mode, "acp_auth");
    assert.deepEqual(junie.args, ["--acp=true"]);
    assert.equal(junie.authMethodId, "jetbrains-account");
    assert.equal(junie.autoOpen, false);
    assert.equal(resolveLoginAutoOpen("junie", true), false);
    assert.equal(junie.env.JUNIE_DATA, path.join(os.homedir(), ".local", "share", "junie"));
    assert.ok(junie.env.JAVA_TOOL_OPTIONS.endsWith(`-Duser.home=${profileDir}`));

    const kiro = buildLoginLaunchSpec("kiro", { command: "kiro-cli", loginCmd: "kiro-cli login" }, "cn", profileDir, fakeResolver);
    assert.equal(kiro.ok, true);
    assert.equal(kiro.mode, "browser");
    assert.deepEqual(kiro.args, ["login", "--license", "free", "--use-device-flow"]);
    assert.equal(kiro.autoOpen, true);
    assert.equal(kiro.env.LOCALAPPDATA, path.join(profileDir, "AppData", "Local"));
    assert.equal(kiro.env.APPDATA, path.join(profileDir, "AppData", "Roaming"));

    const codearts = buildLoginLaunchSpec("codearts", { command: "codearts", loginCmd: "codearts auth login" }, "cn", profileDir, fakeResolver);
    assert.equal(codearts.ok, true);
    assert.equal(codearts.mode, "browser");
    assert.deepEqual(codearts.args, ["auth", "login"]);
    assert.equal(codearts.fallbackAuthUrl, "https://codearts.huaweicloud.com/portal/settings/cli-auth");
    assert.match(codearts.guidance, /CODEARTS_CLI_AK/);
    assert.equal(codearts.env.XDG_DATA_HOME, path.join(profileDir, "data"));
  });
}
