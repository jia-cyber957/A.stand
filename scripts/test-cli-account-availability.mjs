import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliAccountSlots, hasUsableCliAccount } from "../src/desktop-ui/core/cli-availability.js";
import { doubaoLocalAccount } from "../src/core/cli-profiles/doubao-local-evidence.mjs";
import { parseCopilotLocalAccount } from "../src/core/cli-profiles/probes/copilot.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { isModelEnabledForDispatch } from "../src/core/store/models.mjs";
import { createDashboardMethods } from "../src/core/orchestrator/dashboard.mjs";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { modelHasRunnableAccount } from "../src/core/orchestrator/cli-account-rotation.mjs";

const fixture = (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-auth-availability-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
function session(root, uid) {
  fs.mkdirSync(path.join(root, uid), { recursive: true });
  fs.writeFileSync(path.join(root, "account"), JSON.stringify({ user_id: uid }));
  fs.writeFileSync(path.join(root, uid, "session"), "opaque local fixture");
}

test("installed/pseudo-ready and unbound defaults cannot be usable", () => {
  const snapshot = {
    engines: { doubao: { installed: true, loggedIn: true, status: "ready" }, copilot: { installed: true, status: "ready" } },
    cliAccounts: { doubao: { loggedIn: true } },
    cliDefaultAccountUnbound: { doubao: true },
    cliAccountProfiles: { doubao: [{ id: "default" }, { id: "backup", enabled: true, loggedIn: false }] },
  };
  assert.deepEqual(cliAccountSlots(snapshot, "doubao").map(({ id }) => id), ["backup"]);
  assert.equal(hasUsableCliAccount(snapshot, "doubao"), false);
  assert.equal(hasUsableCliAccount(snapshot, "copilot"), false);
  snapshot.cliAccountProfiles.doubao[1].loggedIn = true;
  assert.equal(hasUsableCliAccount(snapshot, "doubao", "backup"), true);
  snapshot.cliAccountProfiles.doubao[1].enabled = false;
  assert.equal(hasUsableCliAccount(snapshot, "doubao"), false);
});

test("explicit noAuthRequired keeps free model access, never a disabled slot", () => {
  const snapshot = {
    engines: { opencode: { installed: true, noAuthRequired: true } },
    cliAccountProfiles: { opencode: [{ id: "default", enabled: true }] },
  };
  assert.equal(hasUsableCliAccount(snapshot, "opencode"), true);
  snapshot.cliAccountProfiles.opencode[0].enabled = false;
  assert.equal(hasUsableCliAccount(snapshot, "opencode"), false);
});

test("Copilot requires the exact active local identity or known credential (never file presence)", () => {
  const main = { login: "example-main", host: "https://github.com" };
  const backup = { login: "example-backup", host: "https://github.com" };
  const config = { last_logged_in_user: main, logged_in_users: [main, backup] };
  const a = parseCopilotLocalAccount(config);
  assert.ok(a.loggedIn);
  assert.deepEqual(parseCopilotLocalAccount({ ...config, unrelated: "format/profile changes" }), a);
  assert.equal(parseCopilotLocalAccount({ ...config, logged_in_users: [backup] }).loggedIn, false);
  assert.equal(parseCopilotLocalAccount({ ...config, last_logged_in_user: undefined }).loggedIn, false);
  assert.notDeepEqual(parseCopilotLocalAccount({ ...config, last_logged_in_user: backup }), a);
  assert.equal(parseCopilotLocalAccount(config, "", { GH_TOKEN: "ghp_badfixture" }).loggedIn, false);
  assert.equal(parseCopilotLocalAccount(null, "", { GH_TOKEN: "github_pat_fake_fixture_only" }).loggedIn, true);
  assert.equal(parseCopilotLocalAccount(null, "other.com:\n  user: someone\n  oauth_token: gho_placeholder_token\n").loggedIn, false);
  assert.ok(parseCopilotLocalAccount(null, "github.com:\n    users:\n        example-main:\n    user: example-main\n").loggedIn);
  assert.equal(parseCopilotLocalAccount(null, "github.com:\n    users:\n        old-user:\n    user: absent\n").loggedIn, false);
});

test("Doubao exact native/vault identities: unbind preserves historical whitelist and relogin restores admission", async (t) => {
  const root = fixture(t);
  const local = path.join(root, "local");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, process.platform === "win32" ? "doubao.cmd" : "doubao"), "", { mode: 0o755 });
  const env = { HOME: root, USERPROFILE: root, LOCALAPPDATA: local, APPDATA: root, PATH: bin, CODEX_HOME: root, DSH_HOME: root, XDG_CONFIG_HOME: root };
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const store = new RelayStore(root);
  const model = { engine: "doubao", mode: "cli", id: "cli:doubao:model-fixture" };
  const owner = { store, engines: { codex: { latestModels: [] }, "deepseek-harness": { latestModels: [] } },
    telemetry: { getSummary: () => ({}) }, cliAccountSnapshots: new Map(), cliAccountProbes: new Map(),
    cliModelProbes: new Map(), extensibleEngines: new Map() };
  const ops = { recentJobs: () => [], runningJobs: () => [], interruptedJobs: () => [], emitStateChange() {} };
  for (const [key, fn] of Object.entries(createCliEnginesMethods(() => ops).private)) ops[key] = fn.bind(owner);
  const dashboard = createDashboardMethods(() => ops).getDashboardState.bind(owner);
  store.getCliAccountProfiles("doubao");
  store.setCliModelWhitelist("doubao", [model.id]);
  const live = path.join(process.platform === "win32" ? path.join(local, "doubao_cli") : path.join(root, ".doubao"), "doubao-cli-pc-login");
  const evidence = () => doubaoLocalAccount({ dataDir: root, home: root, env: { LOCALAPPDATA: local } });
  assert.equal(modelHasRunnableAccount(store, model), false);
  session(live, "fixture-main");
  assert.equal(evidence().loggedIn, true);
  assert.equal(modelHasRunnableAccount(store, model), true);
  assert.equal(hasUsableCliAccount(await dashboard(), "doubao"), true);

  const backup = store.addCliAccountProfile("doubao", "fixture backup").profile;
  const vault = path.join(root, "cli-profiles", "doubao", backup.id, "doubao-cli-pc-login");
  fs.mkdirSync(vault, { recursive: true });
  assert.equal(doubaoLocalAccount({ dataDir: root, profileId: backup.id, env: { LOCALAPPDATA: local } }).loggedIn, false);
  store.deleteCliAccountProfile("doubao", "default");
  assert.equal(evidence().loggedIn, true, "native login remains untouched");
  const reloaded = new RelayStore(root);
  owner.store = reloaded;
  const signedOut = await dashboard();
  assert.equal(hasUsableCliAccount(signedOut, "doubao"), false);
  assert.equal(signedOut.engines.doubao.status, "unauthenticated");
  assert.deepEqual(signedOut.cliModelWhitelist.doubao, [model.id]);
  assert.equal(modelHasRunnableAccount(reloaded, model), false, "unbound native and empty backup cannot accept work");
  assert.deepEqual(reloaded.getCliModelWhitelist().doubao, [model.id]);
  assert.equal(isModelEnabledForDispatch(reloaded, model), true, "saved selection is independent of availability");

  session(vault, "fixture-backup");
  assert.equal(doubaoLocalAccount({ dataDir: root, profileId: backup.id, env: { LOCALAPPDATA: local } }).userId, "fixture-backup");
  assert.equal(modelHasRunnableAccount(reloaded, model), true, "signed in bound backup makes saved model available again");
  const restored = await dashboard();
  assert.equal(restored.cliAccounts.doubao.loggedIn, false, "unbound default stays out");
  assert.equal(hasUsableCliAccount(restored, "doubao", backup.id), true);
  assert.equal(restored.engines.doubao.status, "ready");
  assert.deepEqual(reloaded.getCliModelWhitelist().doubao, [model.id]);
});
