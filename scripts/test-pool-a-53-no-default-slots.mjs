import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayStore } from "../src/core/store.mjs";
import { DEFAULT_MODELS, CLI_DEFAULT_MODELS_MAP } from "../src/core/constants.mjs";
import {
  canonicalizeLegacyModelId, isLegacyDefaultModelId, isValidModelRef,
} from "../src/core/store/model-refs.mjs";
import { shouldReuseSession, sessionBindingIssue } from "../src/core/orchestrator/session-binding.mjs";
import { selectRoleModels } from "../src/core/model-cooldown.mjs";
import { UniversalHeadlessEngine } from "../src/engines/universal-headless.mjs";
import { registerProvidersAndQueueTool } from "../src/daemon/mcp-tools/providers-and-queue.mjs";

const CODEX = "cli:codex:gpt-5-codex";
const CLAUDE = "cli:claude-code:claude-opus-4-6";
let passed = 0;
function ok(name, fn) {
  try { fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (e) { console.error(`FAIL ${name}: ${e?.stack || e}`); process.exitCode = 1; }
}
async function okAsync(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (e) { console.error(`FAIL ${name}: ${e?.stack || e}`); process.exitCode = 1; }
}
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-p53-"));
  return { dir, store: new RelayStore(dir) };
}
function cleanup(dir) { fs.rmSync(dir, { recursive: true, force: true }); }

ok("no *-default slots in default catalogs / default queue", () => {
  for (const m of DEFAULT_MODELS) assert.equal(isLegacyDefaultModelId(m.id), false, m.id);
  for (const list of Object.values(CLI_DEFAULT_MODELS_MAP)) {
    for (const m of list) assert.equal(isLegacyDefaultModelId(m.id), false, m.id);
  }
  const { dir, store } = tmpStore();
  try {
    assert.deepEqual(store.settings.roles.oracle.queue, [CODEX]);
    assert.deepEqual(store.settings.roles.hephaestus.queue, [CODEX]);
    assert.equal(store.settings.roles.oracle.queueTiers[CODEX], "T2");
    for (const m of store.listDiscoveredModels()) assert.equal(isLegacyDefaultModelId(m.id), false, m.id);
  } finally { cleanup(dir); }
});

ok("legacy id classification + canonical mapping (account profileId default untouched)", () => {
  assert.equal(isLegacyDefaultModelId("cli-codex-default"), true);
  assert.equal(isLegacyDefaultModelId("cli-claude-default"), true);
  assert.equal(isLegacyDefaultModelId("cli:amp:default"), true);
  assert.equal(isLegacyDefaultModelId("cli-agy-default"), true);
  assert.equal(isLegacyDefaultModelId("default"), false);
  assert.equal(isLegacyDefaultModelId(CODEX), false);
  assert.equal(canonicalizeLegacyModelId("cli-codex-default"), CODEX);
  assert.equal(canonicalizeLegacyModelId("cli-claude-default"), CLAUDE);
  assert.equal(canonicalizeLegacyModelId("cli:claude-code:default"), CLAUDE);
  assert.equal(canonicalizeLegacyModelId("cli:amp:default"), null, "no-discovery engine must not guess");
  assert.equal(canonicalizeLegacyModelId("cli-agy-default"), null);
  assert.equal(canonicalizeLegacyModelId("default"), "default");
  assert.equal(canonicalizeLegacyModelId(CODEX), CODEX);
  // catalog isDefault metadata wins when present
  const catalog = [{ id: "cli:codex:gpt-real-9", engine: "codex", modelName: "gpt-real-9", isDefault: true }];
  assert.equal(canonicalizeLegacyModelId("cli-codex-default", catalog), "cli:codex:gpt-real-9");
  assert.equal(isValidModelRef("cli-codex-default", new Set(["cli-codex-default"])), false);
});

ok("settings-loader migrates queue/tiers/accounts/whitelist/pricing/inspector, preserves profileId default", () => {
  const { dir, store: seed } = tmpStore();
  try {
    const s = seed.settings;
    s.roles.oracle.queue = ["cli-codex-default", "cli-claude-default", "cli:amp:default"];
    s.roles.oracle.modelId = "cli-codex-default";
    s.roles.oracle.queueTiers = { "cli-codex-default": "T1", "cli-claude-default": "T3" };
    s.roles.oracle.queueAccounts = { "cli-codex-default": "default", "cli-claude-default": "profile-a" };
    s.cliModelWhitelist = { codex: ["cli-codex-default"], amp: ["cli:amp:default"] };
    s.pricing = { defaultCacheMultiplier: 0.1, models: { "cli-codex-default": { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0, cacheMultiplier: 0.5 } } };
    s.inspectorModelId = "cli-claude-default";
    s.models = s.models.map((m) => m.id === CODEX ? { ...m, id: "cli-codex-default", modelName: "" } : m);
    seed.saveSettings();
    const store = new RelayStore(dir);
    assert.deepEqual(store.settings.roles.oracle.queue, [CODEX, CLAUDE], "amp legacy drops (no real model known)");
    assert.equal(store.settings.roles.oracle.modelId, CODEX);
    assert.equal(store.settings.roles.oracle.queueTiers[CODEX], "T1");
    assert.equal(store.settings.roles.oracle.queueTiers[CLAUDE], "T3");
    assert.equal(store.settings.roles.oracle.queueAccounts[CODEX], "default", "account profileId default preserved verbatim");
    assert.equal(store.settings.roles.oracle.queueAccounts[CLAUDE], "profile-a");
    assert.deepEqual(store.settings.cliModelWhitelist.codex, [CODEX]);
    assert.deepEqual(store.settings.cliModelWhitelist.amp, []);
    assert.equal(store.settings.pricing.models[CODEX].outputPer1M, 2);
    assert.equal(store.settings.pricing.models["cli-codex-default"], undefined);
    assert.equal(store.settings.inspectorModelId, CLAUDE);
    assert.ok(store.settings.models.some((m) => m.id === CODEX));
    assert.ok(!store.settings.models.some((m) => m.id === "cli-codex-default"));
  } finally { cleanup(dir); }
});

ok("settings-loader migrates cooldown composite keys, preserving scope profileId", () => {
  const { dir, store: seed } = tmpStore();
  try {
    const until = Date.now() + 60_000;
    fs.writeFileSync(path.join(dir, "cooldowns.json"), JSON.stringify({
      tailSeq: 2,
      items: {
        "cli-codex-default::codex::default": { modelId: "cli-codex-default", accountScope: "codex::default", untilMs: until, reason: "quota_depleted", manualOnly: true, tailSeq: 1 },
        "cli:claude-code:default::claude-code::default": { modelId: "cli:claude-code:default", accountScope: "claude-code::default", untilMs: until, reason: "quota_depleted", manualOnly: true, tailSeq: 2 },
      },
      accountRotation: { "cli-codex-default": { engine: "codex", profileId: "default" } },
    }), "utf8");
    const store = new RelayStore(dir);
    const hit = store.getActiveCooldown(CODEX, { accountScope: "codex::default" });
    assert.ok(hit, "canonical lookup hits migrated codex bucket");
    assert.equal(hit.modelId, CODEX);
    assert.ok(store.getActiveCooldown(CLAUDE, { accountScope: "claude-code::default" }));
    assert.equal(store.cooldowns.accountRotation[CODEX].profileId, "default");
    assert.equal(store.cooldowns.accountRotation["cli-codex-default"], undefined);
    // legacy-form lookup still matches (runtime compat)
    assert.ok(store.getActiveCooldown("cli-codex-default", { accountScope: "codex::default" }));
  } finally { cleanup(dir); }
});

ok("top-settings + pricing + whitelist reject legacy writes", () => {
  const { dir, store } = tmpStore();
  try {
    const is400 = (fn) => assert.throws(fn, (e) => e.status === 400 && /废除|显式/.test(e.message));
    is400(() => store.updateTopSettings({ roles: { oracle: { queue: ["cli-codex-default"] } } }));
    is400(() => store.updateTopSettings({ roles: { hephaestus: { queue: ["cli:amp:default"] } } }));
    is400(() => store.updateTopSettings({ roles: { oracle: { modelId: "cli-claude-default" } } }));
    is400(() => store.updateTopSettings({ inspectorModelId: "cli-codex-default" }));
    is400(() => store.updatePricing({ models: [{ modelId: "cli-codex-default", outputPer1M: 9 }] }));
    assert.equal(store.setCliModelWhitelist("codex", ["cli-codex-default"]).ok, false);
    // canonical writes still work
    store.updateTopSettings({ roles: { hephaestus: { queue: [CODEX, CLAUDE] } } });
    assert.deepEqual(store.settings.roles.hephaestus.queue, [CODEX, CLAUDE]);
    store.updatePricing({ models: [{ modelId: CODEX, outputPer1M: 9 }] });
    assert.equal(store.settings.pricing.models[CODEX].outputPer1M, 9);
  } finally { cleanup(dir); }
});

ok("session-binding + selectRoleModels bridge legacy <-> canonical", () => {
  const existing = { cwd: "/tmp/wt", engine: "codex", modelId: "cli-codex-default" };
  assert.equal(shouldReuseSession({ cleanRequestedSid: "s1", existing, effectiveCwd: "/tmp/wt", engineId: "codex", modelId: CODEX }), true);
  assert.equal(sessionBindingIssue({ boundCheckout: "/tmp/wt", cleanRequestedSid: "s1", existing, effectiveCwd: "/tmp/wt", engineId: "codex", modelId: CODEX }), "");
  assert.equal(sessionBindingIssue({ boundCheckout: "/tmp/wt", cleanRequestedSid: "s1", existing, effectiveCwd: "/tmp/wt", engineId: "codex", modelId: "cli:codex:other" }), "session_model_mismatch");
  const queue = [{ id: CODEX, engine: "codex" }];
  const resumed = selectRoleModels({ role: "oracle", queue, resumeRecord: { modelId: "cli-codex-default", engine: "codex", sessionId: "s1" } });
  assert.equal(resumed.selected.id, CODEX);
  assert.equal(resumed.resumeForced, true);
  const picked = selectRoleModels({ role: "oracle", queue, requestedModelId: "cli-codex-default" });
  assert.equal(picked.selected.id, CODEX);
});

await okAsync("MCP providers-and-queue rejects legacy writes", async () => {
  const { dir, store } = tmpStore();
  try {
    let handler = null;
    registerProvidersAndQueueTool({ registerTool: (_n, _s, fn) => { handler = fn; } }, {
      store, orchestrator: { getDashboardState: async () => ({ engines: {}, cliAccountProfiles: {}, cliAccounts: {} }) },
      broadcast: () => {}, recordCall: () => {},
    });
    const res = await handler({ queueRole: "oracle", queueModelIds: ["cli-codex-default"] });
    const text = JSON.stringify(res);
    assert.match(text, /废除|LEGACY|显式/);
    assert.deepEqual(store.settings.roles.oracle.queue, [CODEX], "rejected MCP write must not persist");
  } finally { cleanup(dir); }
});

await okAsync("no-discovery custom CLI: empty catalog, no spawn, 尚未选择模型 surface", async () => {
  const engine = new UniversalHeadlessEngine({
    id: "my-cli", labelEn: "My CLI", labelZh: "我的CLI", protocol: "headless",
    command: process.execPath, args: ["-e", "process.stdout.write('x')"], capabilities: {},
  }, () => ({ command: process.execPath }));
  const models = await engine.listModels();
  assert.deepEqual(models, []);
  const { dir, store } = tmpStore();
  try {
    store.upsertCustomCliEngine({ id: "my-cli", name: "My CLI", command: "node", args: ["{prompt}"], protocol: "headless" });
    assert.equal(store.getModelById("cli:my-cli:default"), null);
    assert.equal(store.getModelById("cli:my-cli:some-real-model")?.modelName, "some-real-model");
    // a queue holding only the legacy slot migrates to empty (尚未选择模型), not to codex
    const s = store.settings;
    s.roles.hephaestus.queue = ["cli:my-cli:default"];
    s.roles.hephaestus.modelId = "cli:my-cli:default";
    store.saveSettings();
    const reloaded = new RelayStore(dir);
    assert.deepEqual(reloaded.settings.roles.hephaestus.queue, []);
    assert.equal(reloaded.settings.roles.hephaestus.modelId, "");
  } finally { cleanup(dir); await engine.shutdown().catch(() => {}); }
});

console.log(`pool-a-53: ${passed} checks passed${process.exitCode ? " (with failures)" : ""}`);
