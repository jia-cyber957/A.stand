import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Load the real swap and rotation functions, but never resolve or spawn a real CLI.
const hooks = registerHooks({
  // Let this regression exercise the private probe gate without creating a dispatcher.
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    return url.endsWith("/src/core/orchestrator.mjs")
      ? { ...loaded, source: Buffer.from(loaded.source).toString("utf8") + "\nexport { resolveProbeAccount };\n" }
      : loaded;
  },
  resolve(specifier, context, nextResolve) {
    const owner = context.parentURL || "";
    let source;
    if (owner.endsWith("/doubao-vault.mjs") && specifier === "./run-cli.mjs") {
      source = "export async function runCli(bin, args) { if (bin !== 'fixture-cli' || args.join() !== '--service-stop') throw new Error('Unexpected CLI call'); return { ok: true }; }";
    } else if (owner.endsWith("/doubao-vault.mjs") && specifier === "../paths.mjs") {
      source = "export function resolveCliPresetBinary() { throw new Error('Real CLI resolution prohibited'); }";
    } else if (owner.endsWith("/cli-account-rotation.mjs") && specifier === "../cli-profiles/doubao-local-evidence.mjs") {
      source = "export function doubaoLocalAccount() { return { loggedIn: true }; }";
    }
    return source ? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true } : nextResolve(specifier, context);
  },
});
const { swapDoubaoAccountVault } = await import("../src/core/cli-profiles/doubao-vault.mjs");
const { activeDoubaoProfile, createAccountRotationProxy } = await import("../src/core/orchestrator/cli-account-rotation.mjs");
const { resolveProbeAccount } = await import("../src/core/orchestrator.mjs");
hooks.deregister();

const TIMEOUT = { timeout: 9000 };
const backupId = "backup";
const switchPending = "__astand_switch_pending__";
const oldMarker = '{\n  "activeProfileId": "default",\n  "updatedAt": "2026-01-01T00:00:00.000Z"\n}\n';
const io = (code, label) => Object.assign(new Error(label), { code });
const storedCp = fs.cpSync;
const storedRm = fs.rmSync;
const storedWrite = fs.writeFileSync;

function fixture(t, { hadLive = true, hadMarker = true, hadTarget = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-dec14-doubao-"));
  const env = { HOME: root, USERPROFILE: root, LOCALAPPDATA: path.join(root, "local") };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^astand-dec14-doubao-/);
    storedRm(root, { recursive: true, force: true });
  });
  const dataDir = path.join(root, "store");
  const vault = path.join(dataDir, "cli-profiles", "doubao");
  const live = path.join(process.platform === "win32" ? path.join(env.LOCALAPPDATA, "doubao_cli") : path.join(root, ".doubao"), "doubao-cli-pc-login");
  const target = path.join(vault, backupId, "doubao-cli-pc-login");
  const defaultVault = path.join(vault, "default", "doubao-cli-pc-login");
  const marker = path.join(vault, "active.json");
  fs.mkdirSync(vault, { recursive: true });
  function writeTree(dir, text) {
    fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
    storedWrite(path.join(dir, "state.txt"), text);
    storedWrite(path.join(dir, "nested", "payload.txt"), text + "\nkept");
  }
  if (hadLive) writeTree(live, "previous");
  if (hadTarget) writeTree(target, "target");
  if (hadMarker) storedWrite(marker, oldMarker);
  return {
    dataDir, vault, live, target, defaultVault, marker,
    active: () => activeDoubaoProfile({ dataDir }),
    switchTo: () => swapDoubaoAccountVault({ dataDir, targetProfileId: backupId, doubaoBin: "fixture-cli" }),
    partial(dir) { fs.mkdirSync(dir, { recursive: true }); storedWrite(path.join(dir, "state.txt"), "partial"); },
  };
}

function tree(root) {
  return [fs.readFileSync(path.join(root, "state.txt"), "utf8"),
    fs.readFileSync(path.join(root, "nested", "payload.txt"), "utf8")];
}

function assertRestored(f) {
  assert.deepEqual(tree(f.live), ["previous", "previous\nkept"]);
  assert.equal(fs.readFileSync(f.marker, "utf8"), oldMarker);
  assert.equal(f.active(), "default");
}

test("failed retry does not overwrite the original checkpoint with the partial target tree", TIMEOUT, async (t) => {
  const f = fixture(t);
  let attempts = 0;
  t.mock.method(fs, "cpSync", (src, dst, options) => {
    if (src === f.target && dst === f.live) {
      f.partial(dst);
      if (++attempts === 1) throw io("EBUSY", "transient target copy");
      throw io("EIO", "second target copy failed");
    }
    return storedCp(src, dst, options);
  });
  const result = await f.switchTo();
  assert.equal(attempts, 2);
  assert.equal(result.ok, false);
  assert.match(result.error, /second target copy failed/);
  assertRestored(f);
  assert.deepEqual(tree(f.target), ["target", "target\nkept"]);
});

test("a partial marker write restores the prior login and exact previous marker", TIMEOUT, async (t) => {
  const f = fixture(t);
  t.mock.method(fs, "writeFileSync", (file, data, options) => {
    if (typeof data === "string" && data.includes('"activeProfileId": "backup"')) {
      storedWrite(file, "partial marker");
      throw io("EIO", "target marker write failed");
    }
    return storedWrite(file, data, options);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, false);
  assert.match(result.error, /target marker write failed/);
  assertRestored(f);
});

test("target copy failure restores the absence of a previous login and marker", TIMEOUT, async (t) => {
  const f = fixture(t, { hadLive: false, hadMarker: false });
  t.mock.method(fs, "cpSync", (src, dst, options) => {
    if (src === f.target && dst === f.live) {
      f.partial(dst);
      throw io("EIO", "target copy failed without prior login");
    }
    return storedCp(src, dst, options);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, false);
  assert.match(result.error, /without prior login/);
  assert.equal(fs.existsSync(f.live), false);
  assert.equal(fs.existsSync(f.marker), false);
  assert.equal(f.active(), "default");
});

test("recovery failure preserves the checkpoint, marks the login unavailable, and blocks retry and dispatch", TIMEOUT, async (t) => {
  const f = fixture(t);
  t.mock.method(fs, "cpSync", (src, dst, options) => {
    if (src === f.target && dst === f.live) {
      f.partial(dst);
      throw io("EIO", "primary target copy failed");
    }
    if (src.includes(path.sep + ".rollback-") && dst === f.live) throw io("EIO", "prior restore failed");
    return storedCp(src, dst, options);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, false);
  assert.equal(result.rollbackFailed, true);
  assert.match(result.error, /primary target copy failed/);
  assert.match(result.error, /prior restore failed/);
  const onDisk = JSON.parse(fs.readFileSync(f.marker, "utf8"));
  assert.equal(onDisk.activeProfileId, switchPending);
  assert.equal(f.active(), null);
  const recovery = path.join(f.vault, onDisk.recoveryDir);
  assert.deepEqual(tree(path.join(recovery, "prior-login")), ["previous", "previous\nkept"]);
  assert.equal(fs.readFileSync(path.join(recovery, "prior-active.json"), "utf8"), oldMarker);
  const retried = await f.switchTo();
  assert.equal(retried.ok, false);
  assert.match(retried.error, /恢复/);
  await assert.rejects(() => rotate(f, assert.fail), { code: "DOUBAO_ACCOUNT_UNAVAILABLE" });
});

test("rollback cleanup failure after commit cannot reverse or misreport a successful switch", TIMEOUT, async (t) => {
  const f = fixture(t);
  t.mock.method(fs, "rmSync", (file, options) => {
    if (path.basename(file).startsWith(".rollback-") && f.active() === backupId) throw io("EIO", "checkpoint cleanup failed");
    return storedRm(file, options);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, true, result.error);
  assert.equal(f.active(), backupId);
  assert.deepEqual(tree(f.live), ["target", "target\nkept"]);
  assert.deepEqual(tree(f.defaultVault), ["previous", "previous\nkept"]);
});

test("switching to a new profile intentionally clears the live login and commits its marker", TIMEOUT, async (t) => {
  const f = fixture(t, { hadTarget: false });
  const result = await f.switchTo();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.hasExistingSession, false);
  assert.equal(f.active(), backupId);
  assert.equal(fs.existsSync(f.live), false);
  assert.deepEqual(tree(f.defaultVault), ["previous", "previous\nkept"]);
});

function rotate(f, switchAccount, runTurn = assert.fail) {
  const store = {
    dataDir: f.dataDir, settings: {}, cooldowns: {},
    getCliAccountProfiles: () => [{ id: "default" }, { id: backupId }],
    getActiveCooldown: () => null,
  };
  const proxy = createAccountRotationProxy({ runTurn }, { engineId: "doubao", store });
  return proxy.runTurn({ model: { id: "cli:doubao:fixture", engine: "doubao", selectedBillingId: backupId }, switchAccount });
}

test("a switch callback that leaves the active marker unchanged cannot launch the requested account", TIMEOUT, async (t) => {
  const f = fixture(t);
  let switched = 0;
  let launched = 0;
  await assert.rejects(() => rotate(f, async () => { switched++; }, async () => { launched++; return {}; }),
    { code: "DOUBAO_ACCOUNT_UNAVAILABLE" });
  assert.equal(switched, 1);
  assert.equal(launched, 0);
  assertRestored(f);
});

test("cooldown probes may use a markerless default, never an unavailable login", TIMEOUT, async (t) => {
  const f = fixture(t, { hadMarker: false });
  const store = { dataDir: f.dataDir };
  const probe = resolveProbeAccount(store, "doubao", "doubao::default");
  assert.ok(probe);
  assert.equal(await probe.run(() => "synthetic probe", new AbortController().signal), "synthetic probe");
  storedWrite(f.marker, JSON.stringify({ activeProfileId: switchPending }));
  assert.equal(resolveProbeAccount(store, "doubao", "doubao::default"), null);
  assert.equal(resolveProbeAccount(store, "doubao", ""), null);
  assert.equal(await probe.run(assert.fail, new AbortController().signal), false);
});

test("transient install failure retries to a consistent committed login", TIMEOUT, async (t) => {
  const f = fixture(t);
  let copies = 0;
  t.mock.method(fs, "cpSync", (src, dst, options) => {
    if (src === f.target && dst === f.live && ++copies === 1) {
      f.partial(dst);
      storedWrite(path.join(dst, "partial-only.txt"), "not part of target");
      throw io("EBUSY", "transient target failure before a successful retry");
    }
    return storedCp(src, dst, options);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, true, result.error);
  assert.equal(copies, 2);
  assert.equal(f.active(), backupId);
  assert.deepEqual(tree(f.live), ["target", "target\nkept"]);
  assert.equal(fs.existsSync(path.join(f.live, "partial-only.txt")), false);
  assert.deepEqual(tree(f.defaultVault), ["previous", "previous\nkept"]);
});

test("if the marker cannot be restored after the login is restored, the switch remains fenced", TIMEOUT, async (t) => {
  const f = fixture(t);
  t.mock.method(fs, "cpSync", (src, dst, options) => {
    if (src === f.target && dst === f.live) throw io("EIO", "primary target copy failed");
    return storedCp(src, dst, options);
  });
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === f.marker && fs.readFileSync(src, "utf8") === oldMarker) throw io("EIO", "previous marker restore failed");
    return rename(src, dst);
  });
  const result = await f.switchTo();
  assert.equal(result.ok, false);
  assert.equal(result.rollbackFailed, true);
  assert.match(result.error, /previous marker restore failed/);
  assert.deepEqual(tree(f.live), ["previous", "previous\nkept"]);
  assert.equal(f.active(), null);
  assert.equal(JSON.parse(fs.readFileSync(f.marker, "utf8")).activeProfileId, switchPending);
});
