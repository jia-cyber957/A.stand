/**
 * Scenario: Codex quota account scoping + the CLI manifest contract.
 *
 * A quota snapshot captured for one account must never be shown for another
 * account, and the manifest must describe every shipped CLI preset.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_MANIFESTS, getCliUiMetadata, listBuiltinCliManifests, listExtensibleCliManifests } from "../../../src/core/cli-catalog/manifest.mjs";
import { QuotaCacheStore } from "../../../src/core/quotas/cache-store.mjs";
import { codexQuotaTarget } from "../../../src/core/quotas/codex-snapshot.mjs";
import { parseCodexQuota } from "../../../src/core/quotas/providers/codex.mjs";
import { quotaSnapshot } from "../../../src/core/quotas/schema.mjs";
import {
  isQuotaForAccountScope,
  normalizeAccountScope,
  readCodexRateLimits,
} from "../../../src/engines/codex/quota.mjs";
import { connectCodexBounded } from "../../../src/engines/codex/connection.mjs";

export async function runQuotaManifestScenarios({ test }) {
  await test("codex quota never crosses account scopes and ensureConnected retries are bounded", async () => {
    // Scope comparison is normalized: Windows paths are case-insensitive.
    const scopeA = normalizeAccountScope(path.join(os.tmpdir(), "CodexA"));
    const scopeB = normalizeAccountScope(path.join(os.tmpdir(), "CodexB"));
    assert.equal(normalizeAccountScope(""), "");
    assert.equal(isQuotaForAccountScope({ accountScope: scopeA }, scopeA.toUpperCase()), process.platform === "win32");
    assert.equal(isQuotaForAccountScope({ accountScope: scopeA }, scopeB), false);
    assert.equal(isQuotaForAccountScope({ accountScope: "" }, scopeA), false);
    assert.equal(isQuotaForAccountScope(null, scopeA), false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "astand-codex-quota-"));
    try {
      const first = codexQuotaTarget({ CODEX_HOME: scopeA, OPENAI_API_KEY: "fixture-a" });
      const otherHome = codexQuotaTarget({ CODEX_HOME: scopeB, OPENAI_API_KEY: "fixture-a" });
      const otherLogin = codexQuotaTarget({ CODEX_HOME: scopeA, OPENAI_API_KEY: "fixture-b" });
      const now = Date.now();
      const snapshot = { accountScope: scopeA, codexIdentity: first.codexIdentity,
        fetchedAtMs: now, stale: false, primary: { usedPercent: 42 } };
      const write = (ledger, target) => ledger.save(quotaSnapshot(target, parseCodexQuota(snapshot)), now,
        { codexTarget: target, codexRateLimits: snapshot });
      const ledger = new QuotaCacheStore(dir);
      await ledger.load();
      assert.equal(ledger.readCodexRateLimits(first), null);
      write(ledger, first);
      write(ledger, otherHome);
      write(ledger, otherLogin);
      await ledger.flush();
      const reopened = new QuotaCacheStore(dir);
      await reopened.load();
      const saved = reopened.readCodexRateLimits(first);
      assert.equal(saved.accountScope, scopeA);
      assert.equal(saved.primary.usedPercent, 42);
      assert.equal(saved.fetchedAtMs, now);
      assert.equal(saved.cached, true);
      assert.equal(reopened.readCodexRateLimits(otherHome), null);
      assert.equal(reopened.readCodexRateLimits(otherLogin), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // A live read must invalidate (never return) a snapshot captured for another account.
    let invalidated = 0;
    const engine = {
      latestRateLimits: { accountScope: scopeA, fetchedAtMs: Date.now(), stale: false, generation: 1 },
      currentAccountScope: () => scopeB,
      isCurrentQuotaSnapshot: () => true,
      ensureConnected: async () => {},
      proc: null,
      initialized: false,
      connectionGeneration: 1,
      connectionAccountScope: scopeB,
    };
    const ctx = {
      invalidateQuota: () => {
        invalidated += 1;
      },
      matchesQuotaScope: () => true,
      request: async () => ({}),
    };
    assert.equal(await readCodexRateLimits(engine, ctx, false), null);
    assert.ok(invalidated > 0, "a foreign-scope snapshot must be marked stale before any refresh");

    // ensureConnected()'s old recursion is now a capped loop.
    let calls = 0;
    await assert.rejects(
      () => connectCodexBounded(async () => {
        calls += 1;
        return false;
      }),
      /did not settle on the active account scope after 3 attempts/
    );
    assert.equal(calls, 3);

    calls = 0;
    await connectCodexBounded(async () => {
      calls += 1;
      return calls >= 2;
    });
    assert.equal(calls, 2, "must stop as soon as a pass settles");

    await assert.rejects(
      () => connectCodexBounded(async () => false, 1),
      /after 1 attempts/
    );
  });

  await test("CLI manifest covers all presets and provides typed UI metadata", () => {
    assert.equal(listBuiltinCliManifests().length, 3);
    assert.equal(listExtensibleCliManifests().length, 18);
    assert.equal(new Set(CLI_MANIFESTS.map(({ id }) => id)).size, 21);
    for (const { id, login, install, probe, quota } of CLI_MANIFESTS) {
      assert.deepEqual(getCliUiMetadata(id), { inAppInstallable: install.inAppInstallable,
        dualRegion: login.dualRegion, regions: login.regions, hasAccountProbe: probe.hasAccountProbe,
        hasOfficialQuota: quota.hasOfficialQuota });
    }
    assert.deepEqual(getCliUiMetadata("custom"), { inAppInstallable: false, dualRegion: false, regions: null,
      hasAccountProbe: false, hasOfficialQuota: false });
  });
}
