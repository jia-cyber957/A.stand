import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkAdapters } from "./check-adapters.mjs";
import { listCliAdapters, normalizeModelCatalog } from "../src/core/downstream/catalog.mjs";
import { executionCapabilities } from "../src/core/downstream/execution.mjs";
import { CLI_QUOTAS, officialQuotaEngine } from "../src/core/cli-catalog/quotas.mjs";
import { unifiedQuotaItems } from "../src/core/quotas/unified.mjs";
import { quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { hydrateCliModelsFromCache, saveCliModelsCache } from "../src/core/cli-profiles.mjs";

const time = { timeout: 10000 };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adapter-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("all built-in adapter declarations have a matching protocol and quota identity", time, () => {
  const defs = listCliAdapters();
  assert.deepEqual(defs.map(d => d.id).sort(), Object.keys(CLI_QUOTAS).sort());
  for (const def of defs) {
    const { protocol, supportsResume, supportsResumeSandboxTightening } = executionCapabilities(def.id);
    assert.equal(protocol, def.protocol);
    assert.equal(supportsResume, def.capabilities.sessions);
    assert.equal(supportsResumeSandboxTightening, def.id === "codex");
    if (def.quota.providerId) for (const region of def.quota.regions || ["default"]) {
      assert.equal(officialQuotaEngine({ provider: def.quota.providerId, region }), def.id);
    }
  }
  assert.equal(executionCapabilities({ id: "custom", protocol: "acp", capabilities: { supportsResumeSandboxTightening: true } }).supportsResumeSandboxTightening, false);
});

test("catalog filters virtual slots and duplicate IDs without rewriting real model names or mixing accounts", time, t => {
  const dataDir = fixture(t);
  const model = { id: "cli:vendor:Team/Model:V2", modelName: "Team/Model:V2", isDefault: true };
  const models = [null, {}, { id: 123 }, { id: "cli:vendor:default" }, { ...model, apiKey: "fixture" },
    { ...model, modelName: "duplicate" }, { id: "cli:vendor:2", modelName: "2" }];
  const clean = normalizeModelCatalog(models, "vendor");
  assert.deepEqual(clean, [{ ...model, engine: "vendor" }, { id: "cli:vendor:2", modelName: "2", engine: "vendor" }]);
  saveCliModelsCache(dataDir, "vendor", "1.0", models, "primary");
  assert.equal(hydrateCliModelsFromCache(dataDir, "vendor", "1.0", {}, "secondary"), null);
  assert.equal(hydrateCliModelsFromCache(dataDir, "vendor", "2.0", {}, "primary"), null);
  assert.deepEqual(hydrateCliModelsFromCache(dataDir, "vendor", "1.0", {}, "primary").map(m => m.id), clean.map(m => m.id));
});

test("the quota ledger cannot upgrade a balance or an unsupported sample to a ring", time, () => {
  const target = { provider: "deepseek", accountScope: "x", profileId: "default", region: "default" };
  const snapshot = quotaSnapshot(target, { windows: [{ label: "balance", remaining: 0, unit: "CNY" }] });
  const read = data => unifiedQuotaItems([{ ...target, snapshot: { ...snapshot, displayMode: "dual_ring", primaryPct: 70, ...data } }], [], null)[0];
  assert.equal(read({}).displayMode, "value_only");
  assert.equal(read({}).valueText, "¥0");
  assert.equal(read({}).primaryPct, null);
  assert.equal(read({ status: "unsupported" }).displayMode, "none");
  assert.equal(read({ usageKnown: false }).displayMode, "none");
  const newest = { ...snapshot, windows: [], displayMode: "dual_ring", observedAt: "2099-01-01T00:00:00Z" };
  const rows = [newest, { ...snapshot, displayMode: "none" }].map(snapshot => ({ ...target, snapshot }));
  assert.equal(unifiedQuotaItems(rows, [], null)[0].valueText, "¥0");
});

test("inspection is read-only, redacts custom commands, and finishes other adapters after an individual failure", time, async t => {
  const homeDir = fixture(t);
  const secret = "private-fixture-value";
  const def = { id: "demo", name: "Demo", protocol: "headless", command: secret, args: [secret] };
  fs.writeFileSync(path.join(homeDir, "settings.json"), JSON.stringify({ customCliEngines: [def] }));
  fs.writeFileSync(path.join(homeDir, "quota-cache.json"), JSON.stringify({ entries: [{ snapshot: { provider: "amp", account: secret,
    windows: [{ label: secret, remaining: 0, unit: "USD" }] } }] }));
  const files = () => fs.readdirSync(homeDir).map(f => [f, fs.readFileSync(path.join(homeDir, f), "utf8"), fs.statSync(path.join(homeDir, f)).mtimeMs]);
  const before = files();
  const options = { homeDir, dataDir: homeDir, env: {}, port: 0, resolveBinary: () => null };
  const report = await checkAdapters(options);
  assert.deepEqual(report.errors, []);
  assert.equal(report.downstream.length, listCliAdapters().length + 1);
  assert.equal(report.upstream.reachable, false);
  assert.deepEqual(report.downstream.find(r => r.id === "amp").modes, ["value_only"]);
  assert.ok(!JSON.stringify(report).includes(secret));
  const second = await checkAdapters({ ...options, resolveBinary: def => {
    if (def.id === "codex") throw Error(secret);
    return null;
  } });
  assert.equal(second.errors.length, 1);
  assert.match(second.errors[0], /codex/);
  assert.ok(!JSON.stringify(second).includes(secret));
  assert.equal(second.downstream.at(-1).id, "demo");
  assert.deepEqual(files(), before);
});
