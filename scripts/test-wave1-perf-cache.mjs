import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCliEnginesMethods } from "../src/core/orchestrator/cli-engines.mjs";
import { createJobPersistenceMethods } from "../src/core/orchestrator/job-persistence.mjs";
import { createJobViewMethods, MAX_CACHED_SNAPSHOTS } from "../src/core/orchestrator/job-view.mjs";
import { TelemetryLogger } from "../src/core/telemetry.mjs";
import { createDaemonHttpServer } from "../src/daemon/http-server.mjs";

async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "astand-wave1-cache-"));
  try {
    return await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function jobView(root) {
  const context = { store: { dataDir: root, settings: {} }, jobs: new Map() };
  const ops = () => methods;
  const methods = Object.fromEntries(Object.entries({
    ...createJobViewMethods(ops).private,
    ...createJobPersistenceMethods(ops),
    isGatekeeperArmed: () => false,
    emitStateChange: () => {},
  }).map(([name, method]) => [name, method.bind(context)]));
  return { context, ...methods };
}

function putSnapshot(dir, id, fields) {
  const file = path.join(dir, id + ".status.json");
  fs.writeFileSync(file, JSON.stringify({ jobId: id, status: "completed", ...fields }));
  return file;
}

await test("job index reconciles equal-mtime replacements, additions and deletions", { timeout: 4000 }, () => fixture(async (root) => {
  const jobs = path.join(root, "jobs");
  fs.mkdirSync(jobs);
  const project = path.join(root, "project");
  const worktree = path.join(root, "worktrees", "job_old");
  const now = Date.now();
  const stamp = Math.floor(now / 1000);
  const old = { title: "before", cwd: worktree, worktree: { repoRoot: project }, startedAt: now - 100 };
  const file = putSnapshot(jobs, "job_old", old);
  fs.utimesSync(file, stamp, stamp);
  const removed = putSnapshot(jobs, "job_delete", { cwd: project, startedAt: now - 200 });
  fs.utimesSync(removed, stamp - 1, stamp - 1);
  const view = jobView(root);
  const disk = (clock) => view.readDiskRecentJobs(120, new Set(), clock);
  assert.deepEqual((await disk(now)).map(({ jobId, title, originCwd }) => [jobId, title, originCwd]), [
    ["job_old", "before", project], ["job_delete", "", project],
  ]);
  assert.equal(view.summarizeJob({ ...old, originalCwd: worktree, status: "running", lastActivityAt: now }, now).originCwd, project);
  assert.equal(view.summarizeJob({ ...old, worktree: undefined, originalCwd: project }, now).originCwd, project);

  const local = { jobId: "job_local", cwd: project, status: "completed", startedAt: now, activities: [] };
  view.writeStatusSnapshot(local, { required: true, force: true });
  assert.equal((await disk(now)).find(({ jobId }) => jobId === local.jobId).originCwd, project);

  const replacement = file + ".replacement";
  fs.writeFileSync(replacement, JSON.stringify({ jobId: "job_old", status: "completed", ...old, title: "edited" }));
  fs.utimesSync(replacement, stamp, stamp);
  const before = fs.statSync(file);
  const after = fs.statSync(replacement);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.notDeepEqual([after.ino, after.birthtimeMs], [before.ino, before.birthtimeMs]);
  fs.renameSync(replacement, file);
  fs.unlinkSync(removed);
  putSnapshot(jobs, "job_external", { cwd: worktree, originalCwd: project, startedAt: now + 100 });
  const check = (rows) => {
    assert.equal(rows.find(({ jobId }) => jobId === "job_old")?.title, "edited");
    assert.equal(rows.find(({ jobId }) => jobId === "job_external")?.originCwd, project);
    assert.ok(rows.some(({ jobId }) => jobId === "job_local"));
    assert.ok(!rows.some(({ jobId }) => jobId === "job_delete"));
  };
  const opened = [];
  const open = fs.promises.open;
  fs.promises.open = (file, ...args) => {
    if (path.dirname(file) === jobs) opened.push(path.basename(file));
    return open(file, ...args);
  };
  try {
    check(await disk(now + 15_001));
  } finally {
    fs.promises.open = open;
  }
  assert.deepEqual(opened.sort(), ["job_external.status.json", "job_old.status.json"]);
  check(await jobView(root).readDiskRecentJobs(120, new Set(), now + 15_001));
}));

await test("both JSONL buffers read only appended bytes and reset across truncation or rotation", { timeout: 4000 }, () => fixture(async (root) => {
  const telemetry = new TelemetryLogger(root);
  const reads = [
    [telemetry.logPath, () => telemetry.readAll()],
    [telemetry.perfLogPath, () => telemetry.readJobPerf(0)],
  ];
  for (const [file, read] of reads) {
    fs.writeFileSync(file, '{"turn":1}\n');
    assert.deepEqual(read(), [{ turn: 1 }]);
    const newRow = Buffer.from('{"turn":2,"text":"缓存"}\n');
    const split = newRow.indexOf(Buffer.from("缓")) + 1;
    const readSync = fs.readSync;
    const offsets = [];
    fs.readSync = (fd, buffer, offset, length, position) => {
      const count = readSync(fd, buffer, offset, length, position);
      offsets.push([position, count]);
      return count;
    };
    try {
      fs.appendFileSync(file, newRow.subarray(0, split));
      assert.deepEqual(read(), [{ turn: 1 }]);
      assert.deepEqual(read(), [{ turn: 1 }]);
      execFileSync(process.execPath, ["-e",
        "require('node:fs').appendFileSync(process.argv[1], Buffer.from(process.argv[2], 'base64'))",
        file, newRow.subarray(split).toString("base64")], { timeout: 2000, windowsHide: true });
      assert.deepEqual(read(), [{ turn: 1 }, { turn: 2, text: "缓存" }]);
      assert.deepEqual(offsets, [[11, split], [11 + split, newRow.length - split]]);
    } finally {
      fs.readSync = readSync;
    }
    fs.writeFileSync(file, '{"turn":3}\n');
    assert.deepEqual(read(), [{ turn: 3 }]);
    fs.writeFileSync(file + ".next", '{"turn":4,"longer":true}\n');
    fs.renameSync(file + ".next", file);
    assert.deepEqual(read(), [{ turn: 4, longer: true }]);
  }
  assert.equal(telemetry.getSummary().totalTurns, 1);
  telemetry.record({ jobKind: "review" });
  telemetry.record({ cacheReported: true, totalInputTokens: 100, cachedInputTokens: 25, outputTokens: 4 });
  const usage = telemetry.getSummary();
  assert.deepEqual([usage.totalTurns, usage.coverageTurns, usage.cumulativeHitRate, usage.totalOutputTokens], [3, 2, 25, 4]);
  telemetry.clear();
  assert.equal(telemetry.getSummary().totalTurns, 0);
  assert.deepEqual(telemetry.readJobPerf(), []);
}));

await test("telemetry keeps O(1) totals and a bounded recent window", { timeout: 6000 }, () => fixture(async (root) => {
  const telemetry = new TelemetryLogger(root);
  const rows = Array.from({ length: 5_000 }, () => JSON.stringify({
    cacheReported: true, totalInputTokens: 10, cachedInputTokens: 5, outputTokens: 1,
  }));
  fs.writeFileSync(telemetry.logPath, rows.join("\n") + "\n");
  fs.writeFileSync(telemetry.perfLogPath, rows.map(() => JSON.stringify({ elapsedMs: 1 })).join("\n") + "\n");
  const summary = telemetry.getSummary();
  assert.equal(summary.totalTurns, 5_000, "totals are a rolling counter, not rows.length");
  assert.equal(summary.totalInputTokens, 50_000);
  assert.equal(summary.cumulativeHitRate, 50);
  assert.equal(summary.chartPoints.length, 20);
  assert.equal(telemetry.readAll().length, 2_000, "raw usage rows stay inside the 2k window");
  assert.equal(telemetry.readJobPerf(0).length, 2_000, "perf rows stay inside the 2k window");
}));

await test("job snapshot bodies are bounded and evicted entries rehydrate on demand", { timeout: 9000 }, () => fixture(async (root) => {
  const jobs = path.join(root, "jobs");
  fs.mkdirSync(jobs);
  const now = Date.now();
  for (let i = 0; i < 600; i++) putSnapshot(jobs, "job_" + i, { cwd: root, startedAt: now - i });
  const view = jobView(root);
  const first = await view.readDiskRecentJobs(500, new Set(), now);
  assert.equal(first.length, 600);
  const opened = [];
  const open = fs.promises.open;
  fs.promises.open = (file, ...args) => {
    if (path.dirname(file) === jobs) opened.push(path.basename(file));
    return open(file, ...args);
  };
  try {
    const second = await view.readDiskRecentJobs(500, new Set(), now);
    assert.equal(second.length, 600, "every row is still served after eviction");
  } finally {
    fs.promises.open = open;
  }
  assert.equal(opened.length, 600 - MAX_CACHED_SNAPSHOTS,
    "only the evicted bodies are re-read from disk");
  assert.ok(opened.every((file) => file.endsWith(".status.json")));
}));

await test("a concurrent snapshot write never drops the row that is being projected", { timeout: 9000 }, () => fixture(async (root) => {
  const jobs = path.join(root, "jobs");
  fs.mkdirSync(jobs);
  const now = Date.now();
  for (let i = 0; i < 600; i++) putSnapshot(jobs, "job_" + i, { cwd: root, startedAt: now - i });
  const view = jobView(root);
  const first = await view.readDiskRecentJobs(500, new Set(), now);
  assert.equal(first.length, 600);
  // While the second page rehydrates the evicted bodies, a concurrent write lands and trims the
  // cache. Without an in-flight guard that trim deletes a body this very read is projecting and
  // the row silently disappears from the list.
  const open = fs.promises.open;
  let injected = false;
  fs.promises.open = (file, ...args) => {
    if (!injected && path.dirname(file) === jobs) {
      injected = true;
      const target = path.join(jobs, "job_new.status.json");
      fs.writeFileSync(target, JSON.stringify({ jobId: "job_new", status: "completed", cwd: root, startedAt: now }));
      view.cacheJobSnapshot("job_new", target, JSON.parse(fs.readFileSync(target, "utf8")), fs.statSync(target));
    }
    return open(file, ...args);
  };
  try {
    const second = await view.readDiskRecentJobs(500, new Set(), now);
    assert.equal(second.length, 600, "an in-flight row must never be dropped by a concurrent eviction");
  } finally {
    fs.promises.open = open;
  }
}));

await test("ACP discovery backs off no-model and failure replies and refreshes on context changes", { timeout: 4000 }, async () => {
  const context = { cliModelProbes: new Map() };
  const methods = createCliEnginesMethods(() => ops).private;
  const ops = { startCliModelProbe: methods.startCliModelProbe.bind(context), emitStateChange() {} };
  let calls = 0;
  let reply = "failed";
  const concrete = { id: "cli:fake-acp:model", isDefault: false };
  const engine = {
    latestModels: [],
    listModels(force) {
      assert.equal(force, true);
      calls++;
      if (reply === "failed") return this.latestModels;
      if (reply === "error") throw new Error("fixture probe failed");
      return this.latestModels = reply === "empty" ? [{ id: "cli:fake-acp:default", isDefault: true }] : [concrete];
    },
  };
  const id = "fake-acp";
  const realNow = Date.now;
  const minute = 60_000;
  let clock = realNow();
  let contextKey = "1.0:account-a";
  Date.now = () => clock;
  const read = async (force) => {
    ops.startCliModelProbe(id, engine, force, contextKey);
    await context.cliModelProbes.get(id);
  };
  try {
    await read();
    clock += minute;
    for (let poll = 0; poll < 100; poll++) await read();
    assert.equal(calls, 1);
    clock += 4 * minute;
    await read();
    assert.equal(calls, 2);
    clock += 14 * minute;
    await read();
    assert.equal(calls, 2);
    clock += minute;
    reply = "empty";
    await read();
    assert.equal(calls, 3);
    clock += 4 * minute;
    await read();
    assert.equal(calls, 3);
    clock += minute;
    await read();
    assert.equal(calls, 4, "transition from failure to a genuine empty response restarts its own backoff");
    reply = "error";
    await read(true);
    assert.equal(calls, 5);
    contextKey = "1.0:account-b";
    reply = "ready";
    await read();
    assert.equal(calls, 6);
    clock += 60 * minute;
    await read();
    assert.equal(calls, 6, "a discovered catalog is stable for the same account and binary version");
    contextKey = "2.0:account-b";
    await read();
    assert.equal(calls, 7);
    await read(true);
    assert.equal(calls, 8);

    let finish;
    engine.listModels = () => {
      calls++;
      return calls === 9 ? new Promise((resolve) => { finish = resolve; }) : [concrete];
    };
    contextKey = "2.0:account-c";
    ops.startCliModelProbe(id, engine, false, contextKey);
    await new Promise((resolve) => setImmediate(resolve));
    ops.startCliModelProbe(id, engine, true, contextKey);
    ops.startCliModelProbe(id, engine, true, contextKey);
    finish([concrete]);
    await context.cliModelProbes.get(id);
    await context.cliModelProbes.get(id);
    assert.equal(calls, 10, "manual refresh queues once behind an in-flight background probe");
  } finally {
    Date.now = realNow;
  }
});

async function withServer(root, orchestrator, telemetry, run) {
  const handle = await createDaemonHttpServer({
    port: 0, store: { dataDir: root }, telemetry, orchestrator, clientRegistry: { listPublic: () => [] },
  });
  try {
    const base = "http://" + handle.host + ":" + handle.port;
    const headers = { "X-Astand-UI-Token": handle.uiToken };
    const state = async (query = "") => {
      const response = await fetch(base + "/api/state" + query, { headers, signal: AbortSignal.timeout(2500) });
      assert.equal(response.status, 200);
      return response.json();
    };
    return await run({ handle, state, base, headers });
  } finally {
    await handle.close();
  }
}

await test("the telemetry endpoint serves 370 ordered buckets independently of the recent window", { timeout: 30_000 }, () => fixture(async (root) => {
  const telemetry = new TelemetryLogger(root);
  const at = (offset) => new Date(2025, 0, 1 + offset).toISOString();
  for (let i = 370; i >= 0; i--) {
    telemetry.record({ ts: at(i), engine: "codex", modelId: "model-a",
      cacheReported: true, totalInputTokens: 10, cachedInputTokens: 4, outputTokens: 3 });
  }
  telemetry.record({ ts: at(370), engine: "codex", modelId: "model-a", jobKind: "review", cacheReported: false });
  telemetry.record({ ts: at(370), engine: "mimo", modelId: "__proto__", totalInputTokens: 5, outputTokens: 2 });
  await withServer(root, { getDashboardState: async () => ({ telemetry: telemetry.getSummary(1) }) }, telemetry, async ({ base, headers }) => {
    const readTelemetry = async () => (await fetch(base + "/api/telemetry?limit=1", { headers, signal: AbortSignal.timeout(2500) })).json();
    const { byDay, recent } = await readTelemetry();
    assert.equal(recent.length, 1);
    assert.deepEqual(byDay.map(({ date }) => date), Array.from({ length: 370 }, (_, i) =>
      new Date(Date.UTC(2025, 0, 2 + i)).toISOString().slice(0, 10)));
    const day = byDay.at(-1);
    assert.deepEqual([day.turns, day.reportedTurns, day.unreportedReviewTurns, day.totalInputTokens,
      day.cachedInputTokens, day.outputTokens], [3, 1, 1, 15, 4, 5]);
    assert.deepEqual(day.byEngine.codex, { turns: 2, totalInputTokens: 10, cachedInputTokens: 4, outputTokens: 3 });
    assert.deepEqual(day.byModel["model-a"], { engine: "codex", turns: 2, totalInputTokens: 10, cachedInputTokens: 4, outputTokens: 3 });
    assert.equal(day.byModel["__proto__"].engine, "mimo");
    telemetry.clear();
    assert.deepEqual((await readTelemetry()).byDay, []);
  });
}));

await test("telemetry assigns a single event to its daemon-local day and preserves its time", { timeout: 30_000 }, () => fixture(async (root) => {
  const previous = process.env.TZ;
  try {
    const ts = "2026-01-01T20:30:00.000Z";
    for (const [zone, day, offset] of [["Pacific/Kiritimati", "2026-01-02", -840], ["Pacific/Honolulu", "2026-01-01", 600]]) {
      process.env.TZ = zone;
      const telemetry = new TelemetryLogger(path.join(root, zone));
      telemetry.record({ ts, engine: "codex", outputTokens: 12 });
      const { byDay, recent, timezoneOffsetMin } = telemetry.getSummary();
      assert.deepEqual(byDay.map(({ date, turns, outputTokens }) => [date, turns, outputTokens]), [[day, 1, 12]]);
      assert.equal(timezoneOffsetMin, offset);
      assert.equal(recent.length, 1);
      assert.equal(recent[0].ts, ts);
      const instant = new Date(recent[0].ts);
      assert.ok(instant >= new Date(`${day}T10:00:00`) && instant < new Date(`${day}T11:00:00`));
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}));

await test("quit requires desktop supervision and an authenticated UI request", { timeout: 30_000 }, () => fixture(async (root) => {
  const markers = ["ASTAND_DESKTOP_SUPERVISED", "ASTAND_TAURI_MANAGED"];
  const original = markers.map((key) => process.env[key]);
  try {
    for (const marker of [null, ...markers]) {
      for (const key of markers) delete process.env[key];
      if (marker) process.env[marker] = "1";
      let calls = 0;
      const server = await createDaemonHttpServer({
        port: 0, store: { dataDir: root }, orchestrator: {}, clientRegistry: { listPublic: () => [] },
        shutdown: () => { calls++; },
      });
      try {
        const request = (headers) => fetch(`http://${server.host}:${server.port}/api/quit`, {
          method: "POST", headers, signal: AbortSignal.timeout(2500),
        });
        const headers = { "X-Astand-UI-Token": server.uiToken };
        for (const denied of [undefined, { "X-Astand-UI-Token": "wrong" }]) {
          const response = await request(denied);
          assert.equal(response.status, 401);
          await response.text();
          assert.equal(calls, 0);
        }
        const response = await request(headers);
        assert.equal(response.status, marker ? 200 : 409);
        assert.deepEqual(await response.json(), marker ? { ok: true } : { ok: false, error: "not_tauri_managed" });
        assert.equal(calls, marker ? 1 : 0);
      } finally {
        await server.close();
      }
    }
  } finally {
    markers.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
  }
}));

await test("100 warm /api/state requests perform no history reads or directory scans", { timeout: 9000 }, () => fixture(async (root) => {
  fs.mkdirSync(path.join(root, "jobs"));
  for (let i = 0; i < 300; i++) {
    putSnapshot(path.join(root, "jobs"), "job_" + i, { cwd: root, startedAt: Date.now() - i });
  }
  const telemetry = new TelemetryLogger(root);
  fs.writeFileSync(telemetry.logPath, '{"cacheReported":true,"totalInputTokens":100,"cachedInputTokens":10}\n'.repeat(25_000));
  fs.writeFileSync(telemetry.perfLogPath, '{"elapsedMs":1200}\n'.repeat(25_000));
  const view = jobView(root);
  const orchestrator = {
    getDashboardState: async () => ({}),
    listRecentJobs: (limit) => view.recentJobs(limit, limit),
    getPerfSummary: () => telemetry.readJobPerf(50),
  };
  await withServer(root, orchestrator, telemetry, async ({ state, base, headers }) => {
    const read = async (path) => (await fetch(base + path, { headers, signal: AbortSignal.timeout(2500) })).json();
    const [wider, normal] = await Promise.all([read("/api/jobs?limit=280"), read("/api/jobs?limit=120")]);
    assert.equal(wider.items.length, 280);
    assert.equal(normal.items.length, 120);
    assert.equal((await read("/api/telemetry")).totalTurns, 25_000);
    const filesystemCalls = [];
    const originals = [];
    for (const [obj, name] of [
      [fs, "readdirSync"], [fs, "readFileSync"], [fs, "openSync"], [fs, "statSync"],
      [fs.promises, "readdir"], [fs.promises, "open"], [fs.promises, "stat"],
    ]) {
      const original = obj[name];
      originals.push([obj, name, original]);
      obj[name] = function (file, ...args) {
        if (String(file).startsWith(root) && !(name === "statSync" && String(file).endsWith(".jsonl"))) {
          filesystemCalls.push([name, file]);
        }
        return original.call(this, file, ...args);
      };
    }
    const times = [];
    const started = performance.now();
    try {
      for (let i = 0; i < 100; i++) {
        const start = performance.now();
        const snapshot = await state();
        times.push(performance.now() - start);
        assert.ok(!("recentJobs" in snapshot) && !("telemetry" in snapshot));
        assert.equal((await read("/api/jobs?limit=120")).items.length, 120);
        const telemetryPage = await read("/api/telemetry");
        assert.equal(telemetryPage.totalInputTokens, 2_500_000);
        assert.equal(telemetryPage.perf.length, 50);
      }
    } finally {
      for (const [obj, name, original] of originals) obj[name] = original;
    }
    assert.deepEqual(filesystemCalls, []);
    times.sort((a, b) => a - b);
    const elapsed = performance.now() - started;
    console.log("warm /api/state x100: " + elapsed.toFixed(1) + " ms total, " + times[94].toFixed(1) + " ms p95");
    assert.ok(elapsed < 6000 && times[94] < 150, "warm latency exceeded the local test budget");
  });
}));

await test("SSE merges reasons and domains, preserves quota events, and publishes reconnect versions", { timeout: 7000 }, () => fixture(async (root) => {
  let emit;
  const orchestrator = {
    getDashboardState: async () => ({}),
    subscribe(listener) { emit = listener; },
  };
  await withServer(root, orchestrator, null, async ({ base, headers, handle, state }) => {
    const signal = AbortSignal.timeout(5000);
    const response = await fetch(base + "/api/events", { headers, signal });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function next() {
      while (true) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const match = /^event: (\S+)\ndata: (.+)$/.exec(frame);
          if (match) return [match[1], JSON.parse(match[2])];
          continue;
        }
        const { value, done } = await reader.read();
        assert.ok(!done, "stream closed before next event");
        buffer += value;
      }
    }
    try {
      emit({ reason: "job_status" });
      handle.broadcast("client_updated");
      handle.broadcast("job_output");
      handle.broadcast("job_status");
      handle.broadcast("quotas_updated");
      handle.broadcast("quotas_updated", ["plugins"]);
      const [quotaEvent, quota] = await next();
      assert.equal(quotaEvent, "quotas_updated");
      assert.deepEqual(quota.domains, ["quotas", "plugins"]);
      const [stateEvent, changed] = await next();
      assert.equal(stateEvent, "state_changed");
      assert.equal(changed.reason, "job_status,client_updated,job_output");
      assert.deepEqual(changed.reasons, ["job_status", "client_updated", "job_output", "quotas_updated"]);
      assert.deepEqual(new Set(changed.domains), new Set(["jobs", "clients", "quotas", "plugins"]));
      assert.equal(changed.domainVersions.jobs, 1);
      assert.deepEqual(quota.domainVersions, { quotas: changed.domainVersions.quotas, plugins: changed.domainVersions.plugins });
      handle.broadcast("job_status");
      handle.broadcast("cli_install");
      const [, updated] = await next();
      assert.equal(updated.domainVersions.jobs, 2);
      assert.equal(updated.domainVersions.cli_install, 1);
      assert.deepEqual(updated.domainVersions, { jobs: 2, cli_install: 1 });
      const full = (await state()).domainVersions;
      assert.deepEqual(full, { jobs: 2, quotas: 1, settings: 0, clients: 1, extensions: 0, cli_install: 1, plugins: 1 });
    } finally {
      await reader.cancel().catch(() => {});
    }
    handle.broadcast("extensions_changed");
    await delay(300);
    assert.equal((await state()).domainVersions.extensions, 1, "full state includes changes missed while disconnected");
  });
}));
