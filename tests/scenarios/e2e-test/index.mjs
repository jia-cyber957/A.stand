/**
 * E2E suite — scenario registry.
 *
 * The suite is a stateful conversation with one daemon instance, so the
 * scenarios run strictly in order and share one context object.
 */
import fs from "node:fs";
import path from "node:path";
import { cleanupChildren, stopDaemon } from "../../fixtures/daemon.mjs";
import { runScenarioSuite } from "../../fixtures/suite-runner.mjs";
import { createTempDir, removeTempDir } from "../../fixtures/temp-dirs.mjs";
import { runRoleSettingsAndMappedDriveHint } from "./role-rules.mjs";
import { runWorktreeScenario } from "./worktrees.mjs";
import { runBoot } from "./daemon/boot.mjs";
import { runLegacyMigration } from "./daemon/legacy-migration.mjs";
import { runSettingsAndQuotas } from "./daemon/settings-quotas.mjs";
import { runCodexPersistence } from "./daemon/codex-persistence.mjs";
import { runStatusAndOutputs } from "./daemon/status-outputs.mjs";
import { runCrashRecovery } from "./daemon/crash-recovery.mjs";

export const E2E_OVERALL_TIMEOUT_MS = Number(process.env.ASTAND_E2E_TIMEOUT_MS) || 900_000;

/**
 * The canonical Codex model id. The retired `cli-codex-default` virtual slot
 * is rejected by the store on every write, so every fixture that used to
 * reference it now points at the real discovered model.
 */
export const CODEX_MODEL_ID = "cli:codex:gpt-5-codex";

/** Run the whole E2E suite (data dir + work dir are created and removed here). */
export async function runE2ESuite({ overallTimeoutMs = E2E_OVERALL_TIMEOUT_MS } = {}) {
  const ctx = {
    tmpData: createTempDir("ar-e2e-data-"),
    tmpWork: createTempDir("ar-e2e-work-"),
    daemon: null,
    api: null,
    mcp: null,
    engineEnv: null,
    dshConfigPath: "",
    dshConfig: "",
    isLiveCodex: false,
    codexTestMode: "Isolated fixture",
    rules: "",
    sessionId: "",
    t1Job: null,
    doneJob: null,
    localChecks: null,
    codexModelId: CODEX_MODEL_ID,
  };

  try {
    runWorktreeScenario();
    runRoleSettingsAndMappedDriveHint(path.join(ctx.tmpData, "role-settings-test"));
    fs.writeFileSync(
      path.join(ctx.tmpWork, "brief.md"),
      "# A.stand Test Brief\n\nCodeword: RELAY-9041\nRole count: 2 (oracle review, hephaestus implementation).\nZero mutation policy: never modify ~/.codex/config.toml.\n",
      "utf8"
    );

    const scenarios = [
      { name: "desktop CSP guard, daemon boot and the master hard switch", run: () => runBoot(ctx) },
      { name: "legacy migration, channel CRUD and secret isolation", run: () => runLegacyMigration(ctx) },
      { name: "v2 settings, quotas and the cooldown exhaustion pause", run: () => runSettingsAndQuotas(ctx) },
      { name: "Codex persistence, timeline replay and the cross-restart cache", run: () => runCodexPersistence(ctx) },
      { name: "X-Ray tool summaries, doorbell, status snapshots and outputs", run: () => runStatusAndOutputs(ctx) },
      { name: "startup crash recovery and dismiss", run: () => runCrashRecovery(ctx) },
    ];
    const { results } = await runScenarioSuite({
      scenarios,
      ctx,
      overallTimeoutMs,
      label: "e2e",
    });
    return { ctx, results };
  } finally {
    await ctx.mcp?.close().catch(() => {});
    await stopDaemon(ctx.daemon).catch(() => {});
    await ctx.localChecks;
    cleanupChildren();
    removeTempDir(ctx.tmpData);
    removeTempDir(ctx.tmpWork);
  }
}
