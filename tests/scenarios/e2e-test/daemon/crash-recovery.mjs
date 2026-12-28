/**
 * Scenario phase: startup crash recovery.
 *
 * Step 9 of the original monolithic E2E script: a stale "running" snapshot
 * whose host process is gone must be surfaced as interrupted on the next
 * daemon boot, while an expired snapshot must stay hidden.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readJson, restartDaemon } from "./session.mjs";
import { writeStatusFile } from "../job-files.mjs";

export async function runCrashRecovery(ctx) {
  console.log("\n=== 9. Startup crash recovery (stale running snapshot with a dead PID) ===");
  const staleJobId = `job_crash${crypto.randomBytes(3).toString("hex")}`;
  const staleStarted = Date.now() - 95_000;
  const staleUpdated = Date.now() - 5_000;
  writeStatusFile(ctx.tmpData, {
    jobId: staleJobId,
    role: "hephaestus",
    slot: "default",
    title: "Crash-recovered refactor",
    cwd: ctx.tmpWork,
    sessionId: "sid-crash-recovery",
    engine: "deepseek-harness",
    modelDisplayName: "crash-model",
    status: "running",
    pid: 0x7ffffffe,
    startedAt: staleStarted,
    updatedAt: staleUpdated,
    lastActivityAt: staleUpdated,
    lastSummary: "editing src/core/store.mjs",
    finishedAt: null,
    elapsedSec: 90,
    error: null,
    logPath: path.join(ctx.tmpData, "jobs", `${staleJobId}.log`),
    outputPath: path.join(ctx.tmpData, "outputs", `${staleJobId}.txt`),
  });
  fs.writeFileSync(path.join(ctx.tmpData, "jobs", `${staleJobId}.log`), "[00:00:00] [cmd_start] edit src/core/store.mjs\n", "utf8");
  // An expired snapshot must be ignored by crash recovery (retention window).
  const expiredJobId = `job_expiredcrash${crypto.randomBytes(2).toString("hex")}`;
  const expiredPath = path.join(ctx.tmpData, "jobs", `${expiredJobId}.status.json`);
  writeStatusFile(ctx.tmpData, {
    jobId: expiredJobId, role: "oracle", slot: "default", title: "Old", status: "running",
    pid: 0x7ffffffe, startedAt: staleStarted, updatedAt: staleUpdated, lastActivityAt: staleUpdated,
    sessionId: "sid-old", logPath: "", outputPath: "",
  });
  const oldMtime = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  fs.utimesSync(expiredPath, oldMtime, oldMtime);

  await restartDaemon(ctx, ctx.engineEnv);

  const recoveredState = await ctx.api.getState();
  const interrupted = recoveredState.interruptedJobs || [];
  const banner = interrupted.find((job) => job.jobId === staleJobId);
  assert.ok(banner, `Expected ${staleJobId} in /api/state.interruptedJobs, got: ${interrupted.map((job) => job.jobId)}`);
  assert.equal(banner.status, "interrupted");
  assert.equal(banner.sessionId, "sid-crash-recovery");
  assert.equal(banner.cwd, ctx.tmpWork);
  assert.equal(banner.role, "hephaestus");
  assert.equal(banner.title, "Crash-recovered refactor");
  assert.equal(banner.lastSummary, "editing src/core/store.mjs");
  assert.match(banner.logPath, new RegExp(`${staleJobId}\\.log$`));
  assert.match(banner.error, /Host\/MCP exited while job was running/);
  assert.ok(!interrupted.some((job) => job.jobId === expiredJobId), "Expired snapshots must not surface");
  assert.ok((await ctx.api.getJobs()).items.some((job) => job.jobId === staleJobId), "Recovered job must appear in recentJobs");
  const rewritten = JSON.parse(fs.readFileSync(path.join(ctx.tmpData, "jobs", `${staleJobId}.status.json`), "utf8"));
  assert.equal(rewritten.status, "interrupted");
  assert.equal(rewritten.finishedAt, staleUpdated, "finishedAt should fall back to the last updatedAt");
  assert.match(rewritten.error, /Host\/MCP exited while job was running/);

  const recoveredDetail = await ctx.api.getJobDetail(staleJobId);
  assert.equal(recoveredDetail.ok, true);
  assert.equal(recoveredDetail.job.status, "interrupted");
  assert.equal(recoveredDetail.job.recovered, true);
  const recoveredEvents = readJson(ctx, `jobs/${staleJobId}.events.json`);
  assert.equal(recoveredEvents.activities[0].kind, "edit");
  assert.equal(recoveredEvents.activities[0].status, "interrupted");
  const interruptedPoll = await ctx.mcp.callTool({ name: "agent_relay_poll", arguments: { jobId: staleJobId } });
  assert.match(interruptedPoll.content[0].text, /\[INTERRUPTED\]/);
  assert.match(interruptedPoll.content[0].text, /sid-crash-recovery/);

  const dismissed = await ctx.api.dismissInterrupted(staleJobId);
  assert.equal(dismissed.state.interruptedJobs.length, 0, "Dismiss must clear the banner");
  assert.ok((await ctx.api.getJobs()).items.some((job) => job.jobId === staleJobId), "Dismissed job stays in history as interrupted");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.tmpData, "jobs", `${staleJobId}.status.json`), "utf8")).status, "interrupted");
  console.log(`Crash recovery & dismiss for ${staleJobId} PASSED.`);

  await ctx.mcp.callTool({
    name: "agent_relay_session",
    arguments: { action: "reset", sessionId: ctx.sessionId, cwd: ctx.tmpWork, role: "oracle" },
  });
}
