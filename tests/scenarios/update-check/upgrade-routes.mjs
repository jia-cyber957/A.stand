/**
 * Scenario: the HTTP routes of the CLI upgrade queue.
 *
 * The daemon must expose start / status / cancel for the queue and refuse a
 * malformed request instead of guessing.
 */
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { createCliUpgradeManager, resolveCliUpgradeTargets } from "../../../src/core/cli-install.mjs";
import { handleUpdates } from "../../../src/daemon/routes/updates.mjs";
import { captureResponse } from "../../fixtures/http.mjs";
import { fakeKillTree, fakeUpgradeChild } from "../../fixtures/mock-cli.mjs";
import { upgradeTarget, waitFor } from "./helpers.mjs";

test("HTTP cli-upgrade routes start, report status and cancel", { timeout: 8_000 }, async () => {
  const targets = [upgradeTarget("alpha"), upgradeTarget("beta")];
  const broadcasts = [];
  const manager = createCliUpgradeManager({
    broadcast: (reason) => broadcasts.push(reason),
    resolveTargets: async ({ engineIds, all }) => ({
      ok: true,
      items: all ? targets : engineIds.map((id) => targets.find((target) => target.engineId === id) || upgradeTarget(id)),
    }),
    spawnUpgrade: () => fakeUpgradeChild({ delayMs: 15 }),
    probeVersion: async () => "2.0.0",
    killTree: fakeKillTree,
    npmMajorProbe: () => 0,
    timeoutMs: 2_000,
  });
  const ctx = {
    store: { dataDir: "unused", settings: { customCliEngines: [] } },
    broadcast: (reason) => broadcasts.push(reason),
    cliUpgradeManager: manager,
  };
  const call = async (method, urlPath, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method;
    req.headers = {};
    const res = captureResponse();
    const url = new URL(`http://127.0.0.1${urlPath}`);
    const segments = url.pathname.split("/").filter(Boolean);
    const handled = await handleUpdates(ctx, req, res, url, segments);
    return { handled, status: res.status, body: res.body };
  };

  const started = await call("POST", "/api/updates/cli-upgrade", { engineIds: ["alpha"] });
  assert.equal(started.handled, true);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.ok, true);
  assert.equal(started.body.snapshot.active, true);
  assert.equal(started.body.snapshot.total, 1);
  assert.equal(started.body.upgrade.batchId, started.body.snapshot.batchId);
  const row = started.body.snapshot.items[0];
  for (const key of ["engineId", "name", "status", "fromVersion", "targetVersion", "actualVersion", "error", "startedAt", "finishedAt"]) {
    assert.ok(key in row, key);
  }

  const status = await call("GET", "/api/updates/cli-upgrade/status");
  assert.equal(status.status, 200);
  assert.equal(status.body.ok, true);
  assert.ok(Array.isArray(status.body.snapshot.items));

  await waitFor(() => !manager.getSnapshot().active, "first route batch");

  const all = await call("POST", "/api/updates/cli-upgrade", { all: true });
  assert.equal(all.status, 202, JSON.stringify(all.body));
  assert.equal(all.body.snapshot.total, 2);
  await waitFor(() => !manager.getSnapshot().active, "all route batch");

  const cancel = await call("POST", "/api/updates/cli-upgrade/cancel", {});
  assert.equal(cancel.status, 200);
  assert.equal(cancel.body.ok, true);
  assert.equal(cancel.body.cancelled, false);

  const bad = await call("POST", "/api/updates/cli-upgrade", {});
  assert.equal(bad.status, 400);
  const badIds = await call("POST", "/api/updates/cli-upgrade", { engineIds: [1] });
  assert.equal(badIds.status, 400);
  assert.ok(broadcasts.includes("cli_upgrade"));
});

test("resolveCliUpgradeTargets restricts all to installed, in-app upgradable npm sources", { timeout: 8_000 }, async () => {
  const updateItems = [
    { engineId: "codex", hasUpdate: true, inAppUpgradable: true, source: "npm", latestVersion: "2.0.0" },
    { engineId: "junie", hasUpdate: true, inAppUpgradable: false, source: "script", latestVersion: "" },
    { engineId: "qoder", hasUpdate: false, inAppUpgradable: true, source: "npm", latestVersion: "3.0.0" },
  ];
  const resolved = await resolveCliUpgradeTargets({
    all: true,
    detectedEngines: { codex: { installed: true, version: "1.0.0" }, junie: { installed: true, version: "0.1.0" } },
    updateItems,
    check: async () => ({ clis: updateItems }),
  });
  assert.equal(resolved.ok, true);
  assert.deepEqual(resolved.items.map((item) => item.engineId), ["codex"]);
  assert.equal(resolved.items[0].targetVersion, "2.0.0");
  assert.equal(resolved.items[0].packageName, "@openai/codex");

  const rejected = await resolveCliUpgradeTargets({
    engineIds: ["junie"],
    detectedEngines: { junie: { installed: true, version: "0.1.0" } },
    updateItems,
    check: async () => ({ clis: updateItems }),
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /junie/);
});
