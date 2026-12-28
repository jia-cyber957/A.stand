/**
 * Scenario: CLI model whitelist / account profile CRUD, install specs,
 * update detection and the install retry / cancellation lifecycle.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { mock } from "node:test";
import {
  buildCliInstallSpec,
  cancelCliInstall,
  checkUpdates,
  compareVersions,
  parseInstallProgress,
  startCliInstall,
} from "../../../src/core/cli-install.mjs";
import { RelayStore } from "../../../src/core/store.mjs";
import { withTempDir } from "../../fixtures/temp-dirs.mjs";

export async function runStoreInstallScenarios({ test }) {
  await test("store persists CLI model whitelist and account profile CRUD", async () => {
    await withTempDir("astand-store-profiles-", async (dir) => {
      const store = new RelayStore(dir);
      for (const id of ["codex", "qoder", "opencode"]) {
        const profiles = store.getCliAccountProfiles(id);
        assert.equal(profiles.length, 1);
        assert.equal(profiles[0].id, "default");
        assert.equal(profiles[0].isDefault, true);
      }
      assert.deepEqual(store.getCliAccountProfiles("kimi"), []);

      const set = store.setCliModelWhitelist("qoder", ["m1", "m1", " m2 ", ""]);
      assert.deepEqual(set.modelIds, ["m1", "m2"]);
      const added = store.addCliAccountProfile("qoder", "Work");
      assert.equal(added.ok, true);
      assert.match(added.profile.id, /^profile-[0-9a-f]{10}$/);

      const reloaded = new RelayStore(dir);
      assert.deepEqual(reloaded.getCliModelWhitelist().qoder, ["m1", "m2"]);
      assert.equal(reloaded.getCliAccountProfiles("qoder").length, 2);
      assert.equal(reloaded.updateCliAccountProfile("qoder", added.profile.id, { enabled: false, label: "Work 2" }).ok, true);
      const afterUpdate = new RelayStore(dir).getCliAccountProfiles("qoder").find((p) => p.id === added.profile.id);
      assert.equal(afterUpdate.enabled, false);
      assert.equal(afterUpdate.label, "Work 2");
      // #1 can be paused and unbound now; both states must persist instead of being rejected.
      assert.equal(reloaded.updateCliAccountProfile("qoder", "default", { enabled: false }).ok, true);
      assert.equal(reloaded.getCliAccountProfiles("qoder").find((p) => p.id === "default").enabled, false);
      const unbound = reloaded.deleteCliAccountProfile("qoder", "default");
      assert.deepEqual([unbound.ok, unbound.unbound], [true, true]);
      assert.deepEqual(reloaded.getCliAccountProfiles("qoder").map((p) => p.id), [added.profile.id]);
      assert.equal(reloaded.deleteCliAccountProfile("qoder", added.profile.id).ok, true);
      assert.equal(reloaded.addCliAccountProfile("kimi", "Nope").ok, false);

      fs.rmSync(path.join(dir, "settings.json"), { force: true });
      fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ version: 3 }), "utf8");
      const legacy = new RelayStore(dir);
      assert.deepEqual(legacy.getCliModelWhitelist(), {});
      assert.equal(legacy.getCliAccountProfiles("codex")[0].id, "default");
    });
  });

  await test("install command builder is fixed-argv and npm 11 script whitelist aware", () => {
    const spec = buildCliInstallSpec({ engineId: "qoder", mode: "install", npmMajor: 11 });
    assert.equal(spec.ok, true);
    assert.equal(spec.command, "npm");
    assert.ok(spec.args.includes("--no-audit"));
    assert.ok(spec.args.includes("--no-fund"));
    assert.ok(spec.args.some((arg) => arg.startsWith("--allow-scripts=@qoder-ai/qodercli")));
    assert.ok(!spec.args.join(" ").includes(";"));

    const legacyNpm = buildCliInstallSpec({ engineId: "qoder", mode: "update", npmMajor: 10 });
    assert.ok(!legacyNpm.args.some((arg) => arg.startsWith("--allow-scripts=")));
    assert.ok(legacyNpm.args.includes("@qoder-ai/qodercli@latest"));
    assert.equal(buildCliInstallSpec({ engineId: "unknown", mode: "install" }).ok, false);

    assert.deepEqual(parseInstallProgress("npm http fetch GET 200 tarball", 10), { percent: 25, stage: "正在从 npm 下载安装包" });
    assert.deepEqual(parseInstallProgress("node-gyp rebuild", 35), { percent: 75, stage: "执行原生初始化脚本" });
    assert.equal(compareVersions("v2.1.0", "2.0.9"), 1);
    assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
  });

  await test("checkUpdates detects app and installed npm CLI updates, fail-silent upstreams", async () => {
    const originalFetch = global.fetch;
    global.fetch = async (url) => {
      const href = String(url);
      if (href.includes("api.github.com")) {
        return { ok: true, json: async () => ({ tag_name: "v9.9.9" }) };
      }
      return { ok: true, json: async () => ({ version: "8.8.8" }) };
    };
    try {
      const result = await checkUpdates({
        currentVersion: "1.0.0",
        detectedEngines: {
          qoder: { installed: true, version: "1.0.0" },
          minimax: { installed: true, version: "2.0.0" },
          doubao: { installed: true, version: "3.0.0" },
          codex: { installed: true, version: "4.0.0" },
          copilot: { installed: true, version: "5.0.0" },
          kiro: { installed: true, version: "1.0.0" },
        },
        force: true,
      });
      assert.equal(result.app.updateAvailable, true);
      assert.equal(result.app.latestVersion, "v9.9.9");
      assert.deepEqual(result.engines.map(({ id }) => id).sort(), ["codex", "copilot", "doubao", "minimax", "qoder"]);
      assert.ok(result.engines.every((item) => item.updateAvailable && item.latestVersion === "8.8.8"));
    } finally {
      global.fetch = originalFetch;
    }
  });

  await test("CLI install retry waits for cancelled child close and concurrent retry cannot spawn twice", async () => {
    const children = [];
    const spawnInstall = () => {
      const child = new EventEmitter();
      children.push(child);
      return child;
    };
    const opts = { engineId: "qoder", spawnInstall, probeNpmVersion: () => 11 };
    assert.equal((await startCliInstall(opts)).ok, true);
    try {
      const cancellation = cancelCliInstall(opts.engineId);
      const retries = [startCliInstall(opts), startCliInstall(opts)];
      children[0].emit("exit", null, "SIGTERM");
      await new Promise(setImmediate);
      assert.equal(children.length, 1);
      children[0].emit("close", null, "SIGTERM");
      assert.deepEqual(await cancellation, { ok: true, cancelled: true });
      assert.deepEqual((await Promise.all(retries)).map((result) => result.ok), [true, false]);
      assert.equal(children.length, 2);
    } finally {
      for (const child of children) child.emit("close", 0);
    }
  });

  if (process.platform !== "win32") {
    await test("CLI install retry waits for a surviving POSIX descendant after the wrapper closes", async () => {
      const descendantCode = `
        process.on("SIGTERM", () => {});
        process.send(process.pid);
        setTimeout(() => process.exit(0), 10_000);
      `;
      const wrapperCode = `
        const { spawn } = require("node:child_process");
        process.on("SIGTERM", () => process.exit(0));
        const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantCode)}], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
        child.once("message", (pid) => console.log(pid));
        setTimeout(() => process.exit(0), 10_000);
      `;
      const wrapper = spawn(process.execPath, ["-e", wrapperCode], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const group = -wrapper.pid;
      const originalKill = process.kill.bind(process);
      const kill = mock.method(process, "kill", originalKill);
      let groupGone = false;
      try {
        const opts = { engineId: "qoder", spawnInstall: () => wrapper, probeNpmVersion: () => 11 };
        assert.equal((await startCliInstall(opts)).ok, true);
        const [ready] = await once(wrapper.stdout, "data", { signal: AbortSignal.timeout(3_000) });
        const descendant = Number(ready.toString().trim());
        assert.ok(descendant > 0);
        const closed = once(wrapper, "close", { signal: AbortSignal.timeout(5_000) });
        const cancellation = cancelCliInstall(opts.engineId);
        const replacement = new EventEmitter();
        const retrySpawn = mock.fn(() => replacement);
        const retry = startCliInstall({ ...opts, spawnInstall: retrySpawn });
        await closed;
        assert.equal(originalKill(descendant, 0), true);
        assert.equal(retrySpawn.mock.callCount(), 0);

        const stopped = await cancellation;
        assert.ok(kill.mock.calls.some(({ arguments: args }) => args[0] === group && args[1] === "SIGKILL"));
        if (stopped.ok) {
          assert.deepEqual(stopped, { ok: true, cancelled: true });
          assert.throws(() => originalKill(group, 0), { code: "ESRCH" });
          groupGone = true;
          assert.equal((await retry).ok, true);
          assert.equal(retrySpawn.mock.callCount(), 1);
          replacement.emit("close", 0);
        } else {
          // A host which leaves orphaned zombies in the process group cannot verify its exit.
          assert.equal(stopped.verified, false);
          assert.deepEqual(await retry, stopped);
          assert.equal(retrySpawn.mock.callCount(), 0);
        }
      } finally {
        kill.mock.restore();
        if (!groupGone && wrapper.pid) {
          try { originalKill(group, "SIGKILL"); } catch {}
        }
      }
    });
  }
}
