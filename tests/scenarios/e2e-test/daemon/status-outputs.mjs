/**
 * Scenario phase: X-Ray tool summaries, the zero-token doorbell and the
 * status snapshots / opt-in settings.
 *
 * Steps 7-8 of the original monolithic E2E script.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseToolActivity } from "../../../../src/engines/acp.mjs";
import { ROOT } from "../../../fixtures/paths.mjs";
import { createMcpSession } from "../../../fixtures/daemon.mjs";
import { runAcpModelDiscovery } from "../acp.mjs";
import { runSummarizeToolInput } from "../tool-input.mjs";
import { askWithPoll, readJson } from "./session.mjs";
import { readStatusFile, runWaitJob, writeStatusFile } from "../job-files.mjs";

export async function runStatusAndOutputs(ctx) {
  console.log("\n=== 7. X-Ray summarizeToolInput & zero-token doorbell (wait-job.mjs) ===");
  runSummarizeToolInput();
  runAcpModelDiscovery();
  assert.equal(parseToolActivity("read", { path: "gateway.go", start_line: 315, end_line: 455 }).meta, "#L315-455");
  assert.equal(parseToolActivity("read", null).kind, "read");
  for (const result of await ctx.localChecks) {
    if (result.status === "rejected") throw result.reason;
  }

  console.log("\n=== 8. Status snapshots, outputs/*.txt & new opt-in settings ===");
  const settingsNow = (await ctx.api.getState()).settings;
  assert.equal(settingsNow.asyncBackgroundMode, false, "asyncBackgroundMode must default to false");
  assert.equal(settingsNow.inspectorEnabled, false, "inspectorEnabled must default to false");
  const statusLimits = JSON.parse(
    (await ctx.mcp.callTool({ name: "agent_relay_session", arguments: { action: "status" } })).content[0].text
  ).limits;
  assert.equal(statusLimits.asyncBackgroundMode, false);
  assert.equal(statusLimits.inspectorEnabled, false);
  assert.ok(statusLimits.waitJobScript?.endsWith("wait-job.mjs"), "status must expose the doorbell script path");

  if (!ctx.isLiveCodex) {
    const startFixtureJob = async (prompt) => {
      const started = await ctx.mcp.callTool({
        name: "agent_relay_ask", arguments: { role: "oracle", cwd: ctx.tmpWork, prompt, waitSec: 0 },
      });
      const match = started.content[0].text.match(/Job (job_[a-f0-9]+)/);
      assert.ok(match, started.content[0].text);
      return match[1];
    };
    const waitForFixtureJob = async (id) => {
      await ctx.mcp.callTool({ name: "agent_relay_poll", arguments: { jobId: id, waitSec: 5 } });
      const detail = (await ctx.api.getJobDetail(id)).job;
      assert.equal(detail.status, readStatusFile(ctx.tmpData, id).status);
      assert.deepEqual(detail.activities, readJson(ctx, `jobs/${id}.events.json`).activities);
      return detail;
    };
    const failed = await waitForFixtureJob(await startFixtureJob("Fixture failure"));
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /fixture failure/);
    assert.equal(failed.activities[0].kind, "thought");

    const interruptedId = await startFixtureJob("Fixture interrupt");
    await ctx.api.sessionAction({ action: "interrupt", jobId: interruptedId });
    const interrupted = await waitForFixtureJob(interruptedId);
    assert.equal(interrupted.status, "interrupted");
    assert.ok(interrupted.activities.some((event) => event.kind === "thought" && event.status === "done"));
    assert.ok(interrupted.activities.some((event) => event.kind === "interrupt"));
    console.log("Failed and explicitly interrupted timelines persisted PASSED.");
  }

  // Every tracked job must have a terminal, atomic status.json with the documented fields.
  const statusFiles = fs.readdirSync(path.join(ctx.tmpData, "jobs")).filter((file) => file.endsWith(".status.json"));
  assert.ok(statusFiles.length > 0, "Expected <dataDir>/jobs/*.status.json snapshots");
  const STATUS_FIELDS = [
    "jobId", "role", "slot", "title", "cwd", "sessionId", "engine", "modelDisplayName", "status", "pid",
    "startedAt", "updatedAt", "lastActivityAt", "lastSummary", "finishedAt", "elapsedSec", "error",
    "logPath", "outputPath",
  ];
  for (const file of statusFiles) {
    const snap = JSON.parse(fs.readFileSync(path.join(ctx.tmpData, "jobs", file), "utf8"));
    for (const field of STATUS_FIELDS) assert.ok(field in snap, `${file} missing field ${field}`);
    assert.ok(["completed", "failed", "interrupted"].includes(snap.status), `${file} left in status=${snap.status}`);
    assert.ok(!file.includes(".tmp"), "Leftover temp status file");
  }

  // Verify live job detail: dashboard exposes recentJobs + /api/jobs/:id returns the timeline
  const doneJob = ctx.doneJob;
  assert.ok(doneJob, "Expected a completed job from the recentJobs snapshot");
  const finishedSnap = JSON.parse(fs.readFileSync(path.join(ctx.tmpData, "jobs", `${doneJob.jobId}.status.json`), "utf8"));
  assert.equal(finishedSnap.status, "completed");
  assert.equal(finishedSnap.sessionId, doneJob.sessionId);

  // Full response text is always persisted for the Lead Agent (even when not truncated).
  const outPath = path.join(ctx.tmpData, "outputs", `${doneJob.jobId}.txt`);
  assert.ok(fs.existsSync(outPath), `Expected full output at ${outPath}`);
  assert.match(fs.readFileSync(outPath, "utf8"), /RELAY-9041|A\.stand/);
  assert.equal(finishedSnap.outputPath, outPath);

  const toggledOn = await ctx.api.updateSettings({ asyncBackgroundMode: true, inspectorEnabled: true });
  assert.equal(toggledOn.settings.asyncBackgroundMode, true);
  assert.equal(toggledOn.settings.inspectorEnabled, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.tmpData, "settings.json"), "utf8")).asyncBackgroundMode, true);
  const statusOn = JSON.parse(
    (await ctx.mcp.callTool({ name: "agent_relay_session", arguments: { action: "status" } })).content[0].text
  ).limits;
  assert.equal(statusOn.asyncBackgroundMode, true);
  assert.equal(statusOn.inspectorEnabled, true);

  // Pool A #49: unknown client `e2e-runner` stays Mode B (`mcp_long_poll`) even when
  // asyncBackgroundMode is ON; open a Mode A (`Antigravity`) session to verify auto-async doorbell.
  assert.equal(statusOn.wakeMode, "mcp_long_poll");
  const modeAClient = await ctx.api.raw("POST", "/api/clients", { label: "Antigravity E2E" });
  assert.equal(modeAClient.ok, true, `Mode A client creation failed: ${JSON.stringify(modeAClient).slice(0, 300)}`);
  const modeAMcp = createMcpSession(ctx.daemon, modeAClient.token);
  await modeAMcp.connect("Antigravity");
  try {
    const modeAStatus = JSON.parse(
      (await modeAMcp.callTool({ name: "agent_relay_session", arguments: { action: "status" } })).content[0].text
    ).limits;
    assert.equal(modeAStatus.wakeMode, "terminal_doorbell");
    // Async Background Mode (Mode A): omitting waitSec must auto-launch async and return the ready-to-run doorbell.
    const autoAsyncRes = await modeAMcp.callTool({
      name: "agent_relay_ask",
      arguments: {
        role: "oracle",
        slot: "auto_async",
        cwd: ctx.tmpWork,
        title: "Auto async",
        // waitSec intentionally omitted -> Mode A + asyncBackgroundMode=true must make this async.
        prompt: "读取 brief.md 并用一句话总结。",
      },
    }, 240_000);
    const autoAsyncText = autoAsyncRes.content[0].text;
    assert.match(autoAsyncText, /^\[Started · async\]/, `Expected auto-async launch, got: ${autoAsyncText}`);
    const autoJob = autoAsyncText.match(/Job (job_[a-f0-9]+)/)?.[1];
    assert.ok(autoJob, `Expected jobId in auto-async reply: ${autoAsyncText}`);
    const doorbellLine = autoAsyncText.split("\n").find((line) => line.startsWith("Doorbell (zero-token background wakeup):"));
    assert.ok(doorbellLine, `Missing doorbell line: ${autoAsyncText}`);
    assert.ok(doorbellLine.includes(`"${path.join(ROOT, "dist", "wait-job.mjs")}"`), `Doorbell must point at dist/wait-job.mjs: ${doorbellLine}`);
    assert.ok(doorbellLine.includes(`--data-dir "${ctx.tmpData}"`), `Doorbell must carry --data-dir: ${doorbellLine}`);
    assert.ok(doorbellLine.trim().endsWith(autoJob), `Doorbell must end with the jobId: ${doorbellLine}`);
    const autoSnap = readStatusFile(ctx.tmpData, autoJob);
    assert.ok(["running", "completed"].includes(autoSnap.status), `Unexpected async status ${autoSnap.status}`);
    assert.ok(autoJob !== doneJob.jobId);
    // Deterministic doorbell check: mark the job completed and confirm the real script exits 0.
    writeStatusFile(ctx.tmpData, { ...autoSnap, status: "completed", finishedAt: Date.now(), updatedAt: Date.now(), lastSummary: "auto async done" });
    const doorbellDone = await runWaitJob(ctx.tmpData, [autoJob], { timeoutMs: 12_000 });
    assert.equal(doorbellDone.code, 0, `Doorbell should exit 0: ${doorbellDone.out}`);
    assert.match(doorbellDone.out, new RegExp(`\\[COMPLETED\\] ${autoJob}`));
    const autoCollect = await modeAMcp.callTool({ name: "agent_relay_poll", arguments: { jobId: autoJob } }, 240_000);
    assert.equal(Boolean(autoCollect.isError), false, autoCollect.content[0].text);
  } finally {
    await modeAMcp.close();
  }

  // Explicit waitSec still forces a blocking/check-in wait even in async mode.
  const explicitWait = await askWithPoll(ctx.mcp, {
    role: "oracle",
    slot: "explicit_wait",
    cwd: ctx.tmpWork,
    title: "Explicit wait",
    prompt: "只用一句话回答：当前目录有哪些文件？",
    waitSec: 30,
  });
  assert.doesNotMatch(explicitWait, /^\[Started · async\]/, `Explicit waitSec must block: ${explicitWait}`);
  assert.match(explicitWait, /\[A\.stand · oracle/);

  await ctx.api.updateSettings({ asyncBackgroundMode: false, inspectorEnabled: false });
  const toggledOff = (await ctx.api.getState()).settings;
  assert.equal(toggledOff.asyncBackgroundMode, false);
  assert.equal(toggledOff.inspectorEnabled, false);
  console.log("status.json snapshots, outputs/*.txt, async doorbell & inspector settings PASSED.");
}
