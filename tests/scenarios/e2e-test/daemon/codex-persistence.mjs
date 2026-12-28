/**
 * Scenario phase: Codex persistence, the structured timeline and the
 * cross-restart prompt cache.
 *
 * Steps 5-6 of the original monolithic E2E script: the three Codex turns, the
 * persisted activity timeline, the legacy log replay, the tracked review run
 * and the honest unreported-usage telemetry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { codexDataDirHint } from "../../../../src/engines/codex/turn.mjs";
import { NO_NESTED_RELAY_RULE } from "../../../../src/core/orchestrator/prompt.mjs";
import { askWithPoll, readJson, restartDaemon } from "./session.mjs";

export async function runCodexPersistence(ctx) {
  const isLiveCodex = ctx.isLiveCodex;
  console.log(`\n=== 5. ${ctx.codexTestMode} Codex persistence & cross-restart cache test ===`);
  const t1Prompt = "读取当前目录下的 brief.md，记住里面的 Codeword 和两个角色名，用一句话极简总结。";
  const getDetail = async (jobId) => (await ctx.api.getJobDetail(jobId)).job;
  const t1Text = await askWithPoll(ctx.mcp, {
    role: "oracle",
    cwd: ctx.tmpWork,
    title: "Brief codeword test",
    prompt: t1Prompt,
  });
  console.log("Turn 1:\n" + t1Text);
  assert.ok(t1Text.includes("RELAY-9041"));
  assert.ok(t1Text.includes("· new ·"), `Expected new session on Turn 1, got: ${t1Text}`);
  const sidMatch = t1Text.match(/sessionId=(\S+?)(?:\s*·|\])/);
  assert.ok(sidMatch && sidMatch[1], `Expected sessionId in Turn 1 footer, got: ${t1Text}`);
  const sessionId = sidMatch[1];
  ctx.sessionId = sessionId;

  const t1Job = (await ctx.api.getJobs()).items.find((job) => job.title === "Brief codeword test");
  ctx.t1Job = t1Job;
  const t1Detail = await getDetail(t1Job.jobId);
  assert.equal(t1Detail.prompt, t1Prompt);
  assert.equal(t1Detail.finalText, t1Text);
  const eventsPath = path.join(ctx.tmpData, "jobs", `${t1Job.jobId}.events.json`);
  const savedTimeline = JSON.parse(fs.readFileSync(eventsPath, "utf8"));
  ctx.savedTimeline = savedTimeline;
  assert.equal(savedTimeline.prompt, t1Prompt);
  assert.deepEqual(savedTimeline.activities, t1Detail.activities);
  if (!isLiveCodex) {
    const [thought, cmd, file, output] = t1Detail.activities;
    assert.equal(t1Detail.activities.length, 4, "Codex starts, deltas, and completions must merge by id");
    assert.equal(thought.kind, "thought");
    assert.equal(thought.status, "done");
    assert.equal(thought.detail, "Check the brief.");
    assert.ok(Number.isFinite(thought.durationSec));
    assert.equal(cmd.kind, "cmd");
    assert.equal(cmd.title, "npm run check");
    assert.equal(cmd.exitCode, 1);
    assert.equal(cmd.status, "error");
    assert.match(cmd.detail, /\n\nfixture stdout$/);
    assert.equal(file.kind, "edit");
    assert.equal(file.title, "brief.md");
    assert.deepEqual([file.added, file.removed], [2, 1]);
    assert.equal(output.kind, "output");
    assert.equal(output.title, "RELAY-9041");
  }
  assert.ok(!fs.readdirSync(path.dirname(eventsPath)).some((name) => name.endsWith(".tmp")));

  const legacyJob = "job_legacy_timeline";
  fs.writeFileSync(path.join(ctx.tmpData, "jobs", `${legacyJob}.log`), [
    `[2026-01-01T00:00:00.000Z] Job ${legacyJob} started (oracle:default)`,
    "[00:00:00] [cmd_start] read src/gateway.go L315-455",
    "[00:00:01] [cmd_start] edit src/gate.go",
    "[00:00:01] [cmd_done] ✓ edit src/gate.go (1s)",
    '[00:00:02] [cmd_start] grep "sessionKeyOf" in gateway/',
    "[00:00:03] [cmd_start] pwsh: go test ./internal/gateway",
    "[00:00:04] [cmd_done] ✓ pwsh: go test ./internal/gateway (1s) → ok",
    "[00:00:05] [cmd_start] pwsh: npm run check",
    "[00:00:06] [cmd_err] ✗ pwsh: npm run check — failed [exit code: 1]",
    "[00:00:07] [thought] 思考 (8s): Read the output.",
    "[00:00:08] [output] writing: Gateway verified.",
  ].join("\n"));
  const legacyDetail = await getDetail(legacyJob);
  assert.deepEqual(legacyDetail.activities.map(({ kind, title, meta }) => [kind, title, meta]), [
    ["read", "gateway.go", "#L315-455"], ["edit", "gate.go", ""], ["search", '"sessionKeyOf"', "gateway/"],
    ["cmd", "go test ./internal/gateway", ""], ["cmd", "npm run check", ""], ["thought", "", ""],
    ["output", "Gateway verified.", ""],
  ]);
  assert.equal(legacyDetail.activities[3].status, "done");
  assert.equal(legacyDetail.activities[4].exitCode, 1);
  assert.equal(legacyDetail.activities[4].status, "error");
  assert.equal(legacyDetail.activities[5].durationSec, 8);

  const t2Prompt = "不要重读文件。只回答刚才 brief.md 里的 Codeword 是什么？";
  const t2Text = await askWithPoll(ctx.mcp, {
    role: "oracle",
    cwd: ctx.tmpWork,
    sessionId,
    prompt: t2Prompt,
  });
  console.log("\nTurn 2 (warm):\n" + t2Text);
  assert.ok(t2Text.includes("RELAY-9041"));
  assert.ok(t2Text.includes("warm"), `Expected warm session on Turn 2, got: ${t2Text}`);
  if (!isLiveCodex) {
    assert.ok(t2Text.includes("90%"), `Expected 90% cache hit on Turn 2, got: ${t2Text}`);
  }

  console.log("\n=== 6. Restarting the v2 daemon completely & verifying Turn 3 cross-restart cache ===");
  await restartDaemon(ctx, ctx.engineEnv);

  const reopened = await getDetail(t1Job.jobId);
  assert.equal(reopened.prompt, t1Prompt);
  assert.equal(reopened.finalText, t1Text);
  assert.deepEqual(reopened.activities, savedTimeline.activities);
  console.log("Structured timeline persistence, disk response, and legacy replay PASSED.");

  const t3Prompt = "不要重读文件。重启后只用 10 个字内回答：Codeword 是什么？";
  const t3Text = await askWithPoll(ctx.mcp, {
    role: "oracle",
    cwd: ctx.tmpWork,
    sessionId,
    prompt: t3Prompt,
  });
  console.log("Turn 3 (after full restart):\n" + t3Text);
  assert.ok(t3Text.includes("RELAY-9041"));
  assert.ok(t3Text.includes("resumed"), "Expected resumed session after server restart!");
  if (!isLiveCodex) {
    assert.ok(t3Text.includes("90%"), `Expected 90% cache hit on Turn 3, got: ${t3Text}`);
  }

  const finalConsole = await ctx.api.getState();
  assert.ok(finalConsole, "the dashboard state must stay available after the restart");
  const tel = await ctx.api.getTelemetry();
  console.log("\nTelemetry Summary:", {
    totalTurns: tel.totalTurns,
    reportedTurns: tel.reportedTurns,
    lastHitRate: tel.lastHitRate,
    cumulativeHitRate: tel.cumulativeHitRate,
    totalCachedTokens: tel.totalCachedTokens,
  });
  assert.equal(tel.totalTurns, 3);
  const maxHit = Math.max(...tel.recent.map((row) => (row.cacheReported ? row.hitRate : 0)));
  assert.ok(maxHit >= 70, `Expected high cache hit rate, got max=${maxHit}%`);
  const trackedSess = (await ctx.api.getSessions()).items.find((item) => item.sessionId === sessionId);
  assert.ok(trackedSess, `Expected session ${sessionId} in /api/sessions`);
  assert.equal(
    trackedSess.title,
    "Brief codeword test",
    `Expected session title "Brief codeword test", got: ${trackedSess.title}`
  );

  // Omitting sessionId must start a clean isolated new session
  const tNew = await askWithPoll(ctx.mcp, {
    role: "oracle",
    cwd: ctx.tmpWork,
    title: "Fresh isolated task",
    prompt: "用一句话确认这是一个全新的会话。",
  });
  console.log("\nTurn New (omitted sessionId -> clean new session):\n" + tNew);
  assert.ok(tNew.includes("· new ·"), `Expected clean new session when sessionId omitted, got: ${tNew}`);
  const newSidMatch = tNew.match(/sessionId=(\S+?)(?:\s*·|\])/);
  assert.ok(
    newSidMatch && newSidMatch[1] && newSidMatch[1] !== sessionId,
    `Expected a distinct new sessionId, got: ${tNew}`
  );

  const jobDir = path.join(ctx.tmpData, "jobs");
  for (const log of fs.readdirSync(jobDir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(jobDir, log), "utf8"), /\[touch\]/);
  }

  // Verify tracked review (agent_relay_ask mode="review") runs through the unified job pipeline
  const revRes = await ctx.mcp.callTool({
    name: "agent_relay_ask",
    arguments: { mode: "review", cwd: ctx.tmpWork, targetType: "uncommittedChanges" },
  });
  assert.equal(Boolean(revRes.isError), false, `Expected agent_relay_ask(mode="review") success, got: ${revRes.content?.[0]?.text}`);
  if (!isLiveCodex) {
    const threads = readJson(ctx, "codex-fixture/fixture-thread.json");
    const ruleBlock = `[Role Custom Rules]\n${ctx.rules}\n[/Role Custom Rules]`;
    const shared=codexDataDirHint({dataDir:ctx.tmpData},"oracle","workspace-write");
    assert.match(shared,/A\.stand shared dirs · READ ONLY/);
    assert.deepEqual(threads[sessionId].prompts, [`${NO_NESTED_RELAY_RULE}\n\n${ruleBlock}\n\n${t1Prompt}`, t2Prompt, t3Prompt].map(p=>shared+p));
    assert.ok(!threads[sessionId].developerInstructions.includes(ruleBlock));
    const reviewSid = revRes.content[0].text.match(/sessionId=(\S+?)(?:\s*·|\])/)?.[1];
    assert.ok(threads[reviewSid]?.developerInstructions.endsWith(ruleBlock));
    await ctx.api.updateSettings({ roles: { oracle: { customRules: "" } } });
    console.log("Codex ask and review first-turn rule injection PASSED.");
  }
  assert.ok(
    fs.readdirSync(jobDir).some((file) => file.startsWith("rev_") && file.endsWith(".log")),
    "Expected tracked rev_*.log created by agent_relay_ask(mode=\"review\")"
  );

  // Codex `review/start` sub-agent usage is never forwarded upstream: the review turn must
  // degrade honestly (N/A, not a fabricated 90% hit) and stay out of the coverage denominator.
  assert.match(
    revRes.content[0].text,
    /cache N\/A \(unreported\)/,
    `Expected honest unreported cache footer on review, got: ${revRes.content[0].text}`
  );
  const reviewTelRows = fs
    .readFileSync(path.join(ctx.tmpData, "telemetry.jsonl"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.jobKind === "review");
  assert.equal(reviewTelRows.length, 1, `Expected exactly 1 review telemetry row, got ${reviewTelRows.length}`);
  assert.equal(reviewTelRows[0].cacheReported, false);
  assert.equal(reviewTelRows[0].usageSkipReason, "codex-review-subagent-usage-not-forwarded");
  const telAfterReview = { telemetry: await ctx.api.getTelemetry() };
  assert.equal(telAfterReview.telemetry.unreportedReviewTurns, 1);
  assert.equal(
    telAfterReview.telemetry.coverageTurns,
    telAfterReview.telemetry.totalTurns - 1,
    "Review turns must be excluded from the cache coverage denominator"
  );
  assert.ok(
    !telAfterReview.telemetry.recent.some((row) => row.jobKind === "review" && row.cacheReported),
    "A review turn must never be recorded as cache-reported"
  );
  console.log("Codex review honest unreported-usage telemetry PASSED.");

  // Verify true parallel async launch (waitSec: 0) + multi-job agent_relay_poll(jobIds)
  const workB=fs.mkdtempSync(path.join(ctx.tmpWork,"separate-writer-"));
  fs.copyFileSync(path.join(ctx.tmpWork,"brief.md"),path.join(workB,"brief.md"));
  const par1 = await ctx.mcp.callTool({
    name: "agent_relay_ask",
    arguments: { role: "oracle", slot: "par_a", cwd: ctx.tmpWork, prompt: "parallel slot A", waitSec: 0 },
  });
  const par2 = await ctx.mcp.callTool({
    name: "agent_relay_ask",
    arguments: { role: "oracle", slot: "par_b", cwd: workB, prompt: "parallel slot B", waitSec: 0 },
  });
  const m1 = par1.content[0].text.match(/Job (job_[a-f0-9]+)/);
  const m2 = par2.content[0].text.match(/Job (job_[a-f0-9]+)/);
  assert.ok(m1 && m2 && m1[1] !== m2[1], `Expected two distinct async jobIds, got: ${par1.content[0].text} | ${par2.content[0].text}`);
  const multiPoll = await ctx.mcp.callTool({
    name: "agent_relay_poll",
    arguments: { jobIds: [m1[1], m2[1]], waitSec: 30 },
  });
  assert.equal(Boolean(multiPoll.isError), false, `Expected pollMany success, got: ${multiPoll.content[0].text}`);
  assert.ok(multiPoll.content[0].text.includes(m1[1]) && multiPoll.content[0].text.includes(m2[1]));
  console.log("Tracked review (ask mode=review), log retention & true parallel waitSec=0 + pollMany checks PASSED.");

  // Verify live job detail: dashboard exposes recentJobs + /api/jobs/:id returns the timeline
  const uiJobsState = { recentJobs: (await ctx.api.getJobs(10)).items };
  const recentJobs = uiJobsState.recentJobs || [];
  assert.ok(Array.isArray(recentJobs) && recentJobs.length > 0, "Expected recentJobs in /api/jobs");
  assert.ok(recentJobs.length <= 10, `Expected recentJobs capped at 10, got ${recentJobs.length}`);
  const doneJob = recentJobs.find((job) => job.status === "completed");
  assert.ok(doneJob, `Expected a completed job in recentJobs, got: ${recentJobs.map((job) => job.status).join(",")}`);
  ctx.doneJob = doneJob;
  for (const key of ["jobId", "role", "status", "elapsedSec", "logPath"]) {
    assert.ok(key in doneJob, `Expected recentJobs entry to include ${key}`);
  }
  // The history projection is deliberately lightweight (Pool A #54): the body /
  // stream fields — including the activity timeline — are served by the job
  // detail route, never repeated on every history row.
  const detailRes = await ctx.api.getJobDetail(doneJob.jobId);
  assert.equal(detailRes.ok, true, `Expected ok:true job detail for ${doneJob.jobId}`);
  assert.ok(Array.isArray(detailRes.job?.activities), "Expected job.activities array in job detail");
  assert.ok(detailRes.job.activities.length > 0, "Expected the completed job to expose its activity timeline");
  const missingDetail = await ctx.api.getJobDetail("job_deadbeef");
  assert.equal(missingDetail.ok, false, "Expected ok:false for unknown jobId");
  console.log(`recentJobs=${recentJobs.length} & /api/jobs/${doneJob.jobId} checked PASSED.`);
}
