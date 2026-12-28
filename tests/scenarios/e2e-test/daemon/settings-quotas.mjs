/**
 * Scenario phase: v2 settings, quotas and the cooldown / exhaustion pause.
 *
 * Step 4 of the original monolithic E2E script: the settings patch contract,
 * the non-blocking `/api/state`, the live Codex model list, the retention
 * pruning and the exhaustion pause driven by a real cooldown entry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { stopDaemon } from "../../../fixtures/daemon.mjs";
import { bootDaemon, restartDaemon } from "./session.mjs";

export async function runSettingsAndQuotas(ctx) {
  console.log("\n=== 4. Testing v2 Settings, Quotas, & Cooldown/Exhaustion Pause ===");
  const updRes = await ctx.api.updateSettings({
    enabled: true,
    maxConcurrency: 4,
    silentCheckinMin: 3,
    longRunCheckinMin: 10,
    retentionDays: 30,
    autoFallbackOnLimit: true,
    roles: { oracle: { queue: [ctx.codexModelId] } },
  });
  const s2 = updRes.settings;
  assert.equal(s2.maxConcurrency, 4);
  assert.equal(s2.silentCheckinMin, 3);
  assert.equal(s2.longRunCheckinMin, 10);
  assert.equal(s2.retentionDays, 30);
  assert.equal(s2.autoFallbackOnLimit, true);
  assert.deepEqual(s2.roles.oracle.queue, [ctx.codexModelId]);

  // Warm call latency check + explicit background quota check
  await ctx.api.getState();
  const tConsole0 = Date.now();
  await ctx.api.getState();
  const consoleMs = Date.now() - tConsole0;
  console.log(`/api/state warm latency: ${consoleMs}ms`);
  assert.ok(consoleMs < 2000, `Expected non-blocking /api/state (<2000ms), took ${consoleMs}ms`);

  const uiQuotaState = await ctx.api.getState(false, true);
  const codexModels = uiQuotaState.codexModels || [];
  assert.ok(codexModels.length >= 1, "Expected live codexModels from model/list");
  console.log(`Codex model/list count: ${codexModels.length} (default=${codexModels[0]?.modelName})`);

  // Verify selecting a dynamic Codex sub-model persists cleanly
  if (codexModels.length >= 2) {
    const alt = codexModels[1];
    const dynUpd = await ctx.api.updateSettings({ roles: { oracle: { modelId: alt.id } } });
    assert.equal(dynUpd.settings.roles.oracle.modelId, alt.id);
    await ctx.api.updateSettings({ roles: { oracle: { queue: [ctx.codexModelId] } } });
  }

  const rl = uiQuotaState.codexRateLimits;
  console.log("Codex rate limits:", rl ? {
    planType: rl.planType,
    primaryRemaining: rl.primary?.remainingPercent,
    secondaryRemaining: rl.secondary?.remainingPercent,
  } : "null (unavailable)");

  // Verify live status tool exposes v2 limits including allowHephaestusFullAccess (default false)
  const statusRes = await ctx.mcp.callTool({
    name: "agent_relay_session",
    arguments: { action: "status" },
  });
  const statusJson = JSON.parse(statusRes.content[0].text);
  assert.equal(statusJson.limits.maxConcurrency, 4);
  assert.equal(statusJson.limits.allowHephaestusFullAccess, false);
  assert.equal(statusJson.limits.allowWorktreeParallelWrite, false);
  const worktreeOn = await ctx.api.updateSettings({ allowWorktreeParallelWrite: true });
  assert.equal(worktreeOn.settings.allowWorktreeParallelWrite, true);
  const liveWorktreeStatus = await ctx.mcp.callTool({
    name: "agent_relay_session", arguments: { action: "status" },
  });
  assert.equal(JSON.parse(liveWorktreeStatus.content[0].text).limits.allowWorktreeParallelWrite, true);
  const worktreeOff = await ctx.api.updateSettings({ allowWorktreeParallelWrite: false });
  assert.equal(worktreeOff.settings.allowWorktreeParallelWrite, false);

  // Verify toggling allowHephaestusFullAccess persists and restores cleanly
  const fullAccOn = await ctx.api.updateSettings({ allowHephaestusFullAccess: true });
  assert.equal(fullAccOn.settings.allowHephaestusFullAccess, true);
  const fullAccOff = await ctx.api.updateSettings({ allowHephaestusFullAccess: false });
  assert.equal(fullAccOff.settings.allowHephaestusFullAccess, false);

  // Verify expired jobs/*.log files are pruned alongside retentionDays
  const pruneJobsDir = path.join(ctx.tmpData, "jobs");
  fs.mkdirSync(pruneJobsDir, { recursive: true });
  const staleLog = path.join(pruneJobsDir, "job_expired_test.log");
  const staleEvents = staleLog.replace(/\.log$/, ".events.json");
  fs.writeFileSync(staleLog, "old log\n", "utf8");
  fs.writeFileSync(staleEvents, JSON.stringify({ prompt: "", activities: [] }), "utf8");
  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  fs.utimesSync(staleLog, oldDate, oldDate);
  fs.utimesSync(staleEvents, oldDate, oldDate);
  await ctx.api.updateSettings({ retentionDays: 30 });
  assert.equal(fs.existsSync(staleLog), false, "Expected expired job log to be pruned by retentionDays");
  assert.equal(fs.existsSync(staleEvents), false, "Expected expired timeline to be pruned by retentionDays");

  // Verify exhaustion pause by temporarily injecting a cooldown into cooldowns.json on a fresh daemon
  await ctx.mcp.close();
  await stopDaemon(ctx.daemon);
  ctx.daemon = null;
  fs.writeFileSync(
    path.join(ctx.tmpData, "cooldowns.json"),
    JSON.stringify({
      items: {
        [ctx.codexModelId]: {
          modelId: ctx.codexModelId,
          untilMs: Date.now() + 3600_000,
          untilIso: new Date(Date.now() + 3600_000).toISOString(),
          reason: "simulated_test_cooldown",
          manualOnly: true,
        },
      },
    }),
    "utf8"
  );
  await bootDaemon(ctx, ctx.engineEnv);
  const exhaustedRes = await ctx.mcp.callTool({
    name: "agent_relay_ask",
    arguments: { role: "oracle", cwd: ctx.tmpWork, prompt: "test pause" },
  });
  assert.ok(
    exhaustedRes.content[0].text.includes("[ALL_ENGINES_EXHAUSTED]"),
    `Expected [ALL_ENGINES_EXHAUSTED], got: ${exhaustedRes.content[0].text}`
  );
  console.log("Exhaustion pause check OK.");

  // Clear cooldown via the REST session-action route
  await ctx.api.sessionAction({ action: "clear_cooldown", modelId: ctx.codexModelId });
  console.log("Clear cooldown check OK.");

  // The Codex round-trip can either run against a live isolated Codex home or
  // against the deterministic in-repo fixture.
  ctx.isLiveCodex = Boolean(process.env.AGENT_RELAY_E2E_CODEX_HOME);
  ctx.codexTestMode = ctx.isLiveCodex ? "Live" : "Isolated fixture";
  ctx.rules = "Provide concise responses.";
  if (!ctx.isLiveCodex) {
    const saved = await ctx.api.updateSettings({ roles: { oracle: { customRules: ctx.rules } } });
    assert.equal(saved.settings.roles.oracle.customRules, ctx.rules);
  }
}
