// Pool A #37~#46 shared contract base (B0). Run: node --test --test-timeout=30000 scripts/test-pool-a-b0-contracts.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { EFFORT_INPUTS, EFFORT_LEVELS, isEffortInput, normalizeEffort } from "../src/core/effort.mjs";
import { redactDiagnostic } from "../src/core/diagnostic-redact.mjs";
import { RelayStore } from "../src/core/store.mjs";
import { cooldownKind, profileIdFromScope } from "../src/core/store/cooldowns.mjs";
import { quotaExpiry, quotaSnapshot } from "../src/core/quotas/schema.mjs";
import { DISPLAY_ONLY_SYNC_KEYS, strategySyncBlocks } from "../src/daemon/mcp-factory.mjs";

function tempStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-b0-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new RelayStore(dir);
}

test("effort: 4 public tiers, legacy off -> low, unknown -> fallback", () => {
  assert.deepEqual([...EFFORT_LEVELS], ["low", "medium", "high", "max"]);
  assert.ok(EFFORT_INPUTS.includes("off"));
  assert.equal(normalizeEffort("off"), "low");
  assert.equal(normalizeEffort("MAX"), "max");
  assert.equal(normalizeEffort("xhigh"), "medium");
  assert.equal(normalizeEffort(undefined, "high"), "high");
  assert.equal(isEffortInput("off"), true);
  assert.equal(isEffortInput("minimum"), false);
});

test("effort: persisted role effort off is downgraded on load and on write", (t) => {
  const store = tempStore(t);
  store.updateTopSettings({ roles: { oracle: { effort: "off" } } });
  assert.equal(store.settings.roles.oracle.effort, "low");
  store.updateTopSettings({ roles: { hephaestus: { effort: "max" } } });
  assert.equal(store.settings.roles.hephaestus.effort, "max");
  const reloaded = new RelayStore(store.dataDir);
  assert.equal(reloaded.settings.roles.oracle.effort, "low");
  assert.equal(reloaded.settings.roles.hephaestus.effort, "max");
});

test("redactDiagnostic strips credentials and caps length", () => {
  const raw = "401 Unauthorized Bearer abc.def.ghi cookie=sessid=s3cr3t; token: tk_live_123456789 " +
    "https://user:pass@example.com/x?access_token=zzz&ok=1 eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig " +
    "sk-ABCDEFGHIJKLMNOP " + "A".repeat(50) + "\u001b[31mred\u001b[0m\nnext";
  const out = redactDiagnostic(raw);
  for (const leak of ["abc.def.ghi", "s3cr3t", "tk_live_123456789", "user:pass", "zzz", "eyJhbGci", "sk-ABCDEFGH", "A".repeat(50)]) {
    assert.equal(out.includes(leak), false, `leaked ${leak}`);
  }
  assert.equal(/[\u0000-\u001f]/.test(out), false);
  assert.ok(out.includes("ok=1"));
  assert.ok(redactDiagnostic("x".repeat(1000)).length <= 240);
});

test("account cooldowns: every bucket visible, kind derived from reason, diagnostic redacted", (t) => {
  const store = tempStore(t);
  store.setCooldown("cli:doubao:m", { reason: "account_auth_failed", manualOnly: true, accountScope: "doubao::default",
    diagnostic: "auth failed Bearer SECRETVALUE123" });
  store.setCooldown("cli:doubao:m", { reason: "quota_depleted", untilMs: Date.now() + 60000, accountScope: "doubao::profile-b" });
  store.setCooldown("cli:codex:gpt-5-codex", { reason: "rate_limit_reached", untilMs: Date.now() + 60000, accountScope: "a".repeat(32) });
  const rows = store.listAccountCooldowns();
  assert.equal(rows.length, 3);
  const auth = rows.find((row) => row.profileId === "default");
  assert.equal(auth.kind, "auth");
  assert.equal(auth.manualOnly, true);
  assert.equal(auth.diagnostic.includes("SECRETVALUE123"), false);
  assert.equal(rows.find((row) => row.profileId === "profile-b").kind, "quota");
  assert.equal(rows.find((row) => row.modelId === "cli:codex:gpt-5-codex").profileId, null);
  assert.equal(cooldownKind("balance_depleted"), "billing");
  assert.equal(cooldownKind("circuit_open"), "circuit");
  assert.equal(profileIdFromScope("codebuddy::"), "default");
  const persisted = fs.readFileSync(store.cooldownsPath, "utf8");
  assert.equal(persisted.includes("SECRETVALUE123"), false, "raw diagnostic never reaches disk");
});

test("clearAccountCooldown: exact account only, unknown account never clears the slot", (t) => {
  const store = tempStore(t);
  store.setCooldown("cli:doubao:m", { reason: "quota_depleted", accountScope: "doubao::default" });
  store.setCooldown("cli:doubao:m", { reason: "quota_depleted", accountScope: "doubao::profile-b" });
  assert.deepEqual(store.clearAccountCooldown("cli:doubao:m", { profileId: "missing" }),
    { ok: false, error: "cooldown_account_not_found" });
  assert.equal(store.listAccountCooldowns().length, 2);
  const one = store.clearAccountCooldown("cli:doubao:m", { profileId: "profile-b" });
  assert.equal(one.ok, true);
  assert.equal(one.scope, "account");
  assert.deepEqual(store.listAccountCooldowns().map((row) => row.profileId), ["default"]);
  const slot = store.clearAccountCooldown("cli:doubao:m");
  assert.equal(slot.scope, "slot");
  assert.equal(store.listAccountCooldowns().length, 0);
  assert.equal(store.clearAccountCooldown("").ok, false);
});

test("quota expiry fields survive snapshot normalisation; unsupported is a real status", () => {
  const snapshot = quotaSnapshot({ provider: "minimax", profileId: "default", accountScope: "b".repeat(32), source: "plugin" }, {
    windows: [{ label: "Credits", remaining: 1200, unit: "credits" }],
    expiresAt: "2027-01-31T00:00:00Z",
    expiryBatches: [{ amount: 1000, unit: "credits", expiresAt: "2026-12-31" }, { amount: "x", expiresAt: "2027-01-01" }],
  });
  assert.equal(snapshot.expiresAt, "2027-01-31T00:00:00.000Z");
  assert.deepEqual(snapshot.expiryBatches, [{ amount: 1000, unit: "credits", expiresAt: "2026-12-31T00:00:00.000Z" }]);
  assert.deepEqual(quotaExpiry({}), {});
  const none = quotaSnapshot({ provider: "x", accountScope: "c".repeat(32) }, { status: "unsupported" });
  assert.equal(none.status, "unsupported");
  assert.equal(none.displayMode, "none");
});

test("strategy sync: display-only keys never block dispatch", () => {
  for (const key of ["quotas", "cooldowns", "accountCooldowns", "revision"]) assert.ok(DISPLAY_ONLY_SYNC_KEYS.has(key));
  for (const key of ["tiers", "activeStrategy", "mode", "strategyOrder"]) assert.equal(DISPLAY_ONLY_SYNC_KEYS.has(key), false);
});

test("strategy sync: quota refresh, change, missing and reset-counter updates never gate a structurally identical queue", () => {
  // A quota refresh can succeed, change values, disappear (missing snapshot) or bump its reset
  // counter while the queue/tiers/strategy stay identical. Every shape must be display-only.
  for (const changed of [["quotas"], ["revision"], ["quotas", "revision"], ["quotas", "cooldowns", "accountCooldowns"]]) {
    assert.equal(strategySyncBlocks(changed), false, JSON.stringify(changed));
  }
  // Real user edits still gate immediately, alone or mixed with display noise.
  for (const changed of [["tiers"], ["activeStrategy"], ["mode"], ["strategyOrder"], ["quotas", "tiers"], ["revision", "activeStrategy"]]) {
    assert.equal(strategySyncBlocks(changed), true, JSON.stringify(changed));
  }
  assert.equal(strategySyncBlocks([]), false);
});
